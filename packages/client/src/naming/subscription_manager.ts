/**
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { NacosAuthError, NacosConnectionError, NacosServerError } from '../common/errors';
import type { NamingTransportClient, NamingConnectionEvent } from '../remote/rpc_transport_client';
import type { NamingLogger } from './interface';
import { buildSubscribeRequest } from './request_builder';
import { ServiceQueue } from './instance_registry';
import { splitGroupedName } from './utils';

export interface SubscriptionState {
  serviceName: string;
  groupName: string;
  wanted: boolean;
  registered: boolean;
  epoch: number;
  generation: number;
  acceptingPushes: boolean;
  redoQueued: boolean;
  /** Whether the cache holds a usable view, independent of remote confirmation. */
  hasView: boolean;
  queue: ServiceQueue;
  listenerCount: number;
}

export interface NamingSubscriptionManagerOptions {
  transport: NamingTransportClient;
  namespace: string;
  logger: NamingLogger;
  /** Routes a subscribe response through the shared cache path. */
  onView(view: unknown, serviceName: string, epoch: number): void;
  onError(error: unknown): void;
  /** Reports whether the cache currently holds a usable view for the service. */
  hasUsableView?: (serviceName: string) => boolean;
}

/**
 * Owns the server subscription fact per grouped service. Listeners themselves
 * live in the cache layer; this class only tracks how many exist and whether the
 * server subscription is wanted or confirmed.
 */
export class NamingSubscriptionManager {
  private readonly transport: NamingTransportClient;
  private readonly namespace: string;
  private readonly logger: NamingLogger;
  private readonly onView: NamingSubscriptionManagerOptions['onView'];
  private readonly onError: NamingSubscriptionManagerOptions['onError'];
  private readonly usableView: ((serviceName: string) => boolean) | undefined;
  private readonly states = new Map<string, SubscriptionState>();
  private readonly unsubscribeTasks = new Map<
    string,
    { generation: number; promise: Promise<void> }
  >();
  /**
   * In-flight subscribe per service. The generation is captured when the caller
   * asks so a request from an older intent is shared only while that intent is
   * still current.
   */
  private readonly ensuring = new Map<string, { generation: number; promise: Promise<void> }>();
  private closed = false;

  constructor(options: NamingSubscriptionManagerOptions) {
    this.transport = options.transport;
    this.namespace = options.namespace;
    this.logger = options.logger;
    this.onView = options.onView;
    this.onError = options.onError;
    this.usableView = options.hasUsableView;
  }

  get(serviceName: string): SubscriptionState | undefined {
    return this.states.get(serviceName);
  }

  all(): SubscriptionState[] {
    return [...this.states.values()];
  }

  hasListener(serviceName: string): boolean {
    const state = this.states.get(serviceName);
    return !!state && state.listenerCount > 0;
  }

  /**
   * Ensures one server subscription for the grouped service, even when a cached
   * view exists. Concurrent callers with the same generation share the in-flight
   * request; a newer intent chains its own request behind the old one.
   */
  ensureSubscribed(serviceName: string): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        new NacosConnectionError('[NamingSubscriptionManager] subscription client is closed'),
      );
    }
    const state = this.stateFor(serviceName);
    if (!state.wanted) {
      // A pending unsubscribe still owns the old confirmation. Renew the intent
      // on the same queue instead of letting discovery reuse that confirmation.
      state.registered = false;
      state.wanted = true;
      state.acceptingPushes = false;
      state.generation += 1;
    }
    if (
      state.registered &&
      state.acceptingPushes &&
      state.epoch === this.transport.epoch &&
      this.hasUsableView(serviceName, state)
    ) {
      return Promise.resolve();
    }
    const generation = state.generation;
    const inFlight = this.ensuring.get(serviceName);
    if (inFlight && inFlight.generation === generation) {
      return inFlight.promise;
    }
    // Capture the intent when queued so a later subscribe/unsubscribe cannot
    // let this request publish a view for a different listener lifetime.
    const task = state.queue.run(async () => {
      if (this.closed) {
        throw new NacosConnectionError('[NamingSubscriptionManager] subscription client is closed');
      }
      if (!this.transport.isConnected()) {
        throw new NacosConnectionError('cannot subscribe while disconnected');
      }
      const { serviceName: plainName, groupName } = splitGroupedName(serviceName);
      const { body: response, epoch: servedEpoch } = await this.requestWithEpoch(
        buildSubscribeRequest('subscribe', this.namespace, plainName, groupName),
        'SubscribeServiceRequest',
      );
      assertSubscribeSuccess('subscribe', serviceName, response);
      if (this.closed || this.states.get(serviceName) !== state) return;
      if (servedEpoch !== this.transport.epoch) return;
      // The server subscription exists on the live connection even when the
      // listener that asked for it already left; retain it for cleanup.
      state.registered = true;
      state.epoch = servedEpoch;
      if (state.generation === generation && state.wanted) {
        state.acceptingPushes = true;
        const info = response && (response as any).serviceInfo;
        this.onView(info, serviceName, servedEpoch);
        state.hasView = this.usableView
          ? this.usableView(serviceName)
          : !!(info && Array.isArray(info.hosts));
        state.generation += 1;
      } else {
        // Obsolete intent: never update the cache or notify a replacement listener.
        state.acceptingPushes = false;
      }
    });
    const tracked: Promise<void> = task
      .catch((error) => {
        if (!this.closed && this.states.get(serviceName) === state) {
          if (state.generation === generation) {
            state.registered = false;
            state.acceptingPushes = false;
          }
        }
        if (!this.closed) {
          this.onError(error);
        }
        throw error;
      })
      .finally(() => {
        if (this.ensuring.get(serviceName)?.promise === tracked) {
          this.ensuring.delete(serviceName);
        }
      });
    this.ensuring.set(serviceName, { generation, promise: tracked });
    return tracked;
  }

  /** Records one application listener and keeps the server subscription wanted. */
  addListener(serviceName: string, clusters: string, _listener: unknown): void {
    if (this.closed) return;
    const state = this.stateFor(serviceName);
    state.listenerCount += 1;
    void this.ensureSubscribed(serviceName).catch(() => {
      // ensureSubscribed already routed the failure to `error` and redo retries.
    });
  }

  /** Removes one listener; the last one sends the unsubscribe request. */
  removeListener(serviceName: string, _clusters: string, _listener?: unknown): void {
    const state = this.states.get(serviceName);
    if (!state) return;
    state.listenerCount = Math.max(0, state.listenerCount - 1);
    if (state.listenerCount > 0) return;
    state.wanted = false;
    state.acceptingPushes = false;
    state.generation += 1;
    const generation = state.generation;
    void this.sendUnsubscribe(state, generation).catch((error) => {
      // Failure stays on the record for redo, but the foreground call must not
      // disappear silently.
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          '[NamingSubscriptionManager] unsubscribe failed for %s: %s',
          serviceName,
          message,
        );
      }
    });
  }

  hasView(serviceName: string): boolean {
    const state = this.states.get(serviceName);
    if (!state) return false;
    return this.hasUsableView(serviceName, state);
  }

  acceptsPush(serviceName: string, epoch: number): boolean {
    const state = this.states.get(serviceName);
    return (
      !this.closed &&
      !!state &&
      state.wanted &&
      state.registered &&
      state.acceptingPushes &&
      state.epoch === epoch
    );
  }

  onConnectionChange(event: NamingConnectionEvent): void {
    if (event.type !== 'disconnected') return;
    for (const state of this.states.values()) {
      state.registered = false;
      state.acceptingPushes = false;
      state.epoch = event.epoch;
    }
  }

  /** Redo subscription request after a connection change. */
  subscribeNow(serviceName: string): Promise<void> {
    return this.ensureSubscribed(serviceName);
  }

  /** Redo remote removal, keeping the record until the response is confirmed. */
  unsubscribeNow(state: SubscriptionState): Promise<void> {
    return this.sendUnsubscribe(state, state.generation);
  }

  /** Redo local cleanup for `subscription wanted=false, registered=false`. */
  removeState(state: SubscriptionState): void {
    if (
      this.states.get(state.serviceName) === state &&
      !state.wanted &&
      !state.registered &&
      state.queue.pending === 0
    ) {
      // Local redo cleanup must not replace the queue of pending foreground calls.
      this.states.delete(state.serviceName);
    }
  }

  runFor<T>(serviceName: string, task: () => Promise<T> | T): Promise<T> {
    return this.stateFor(serviceName).queue.run(task);
  }

  close(): void {
    this.closed = true;
    this.ensuring.clear();
    this.unsubscribeTasks.clear();
    for (const state of this.states.values()) {
      state.wanted = false;
      state.acceptingPushes = false;
    }
    this.states.clear();
    // No unsubscribe on close; the server drops the connection's subscriptions.
  }

  private async requestWithEpoch<Res = any>(
    message: any,
    requestType: string,
  ): Promise<{ body: Res; epoch: number }> {
    if (this.transport.requestWithEpoch) {
      return this.transport.requestWithEpoch<Res>(message, requestType);
    }
    const epoch = this.transport.epoch;
    const body = await this.transport.request<Res>(message, requestType);
    return { body, epoch };
  }

  private hasUsableView(serviceName: string, state: SubscriptionState): boolean {
    if (this.usableView) return this.usableView(serviceName);
    return state.hasView;
  }

  private sendUnsubscribe(state: SubscriptionState, generation: number): Promise<void> {
    if (this.closed || this.states.get(state.serviceName) !== state) {
      return Promise.resolve();
    }
    const serviceName = state.serviceName;
    if (!this.transport.isConnected()) {
      return Promise.reject(new NacosConnectionError('cannot unsubscribe while disconnected'));
    }
    const existing = this.unsubscribeTasks.get(serviceName);
    if (existing && existing.generation === generation && existing.promise) {
      return existing.promise;
    }
    const task = state.queue.run(async () => {
      if (this.closed || this.states.get(serviceName) !== state) {
        return;
      }
      const { serviceName: plainName, groupName } = splitGroupedName(serviceName);
      const { body: response, epoch: servedEpoch } = await this.requestWithEpoch(
        buildSubscribeRequest('unsubscribe', this.namespace, plainName, groupName),
        'SubscribeServiceRequest',
      );
      assertSubscribeSuccess('unsubscribe', serviceName, response);
      if (this.closed || this.states.get(serviceName) !== state) {
        return;
      }
      if (servedEpoch !== this.transport.epoch) return;
      state.registered = false;
      state.epoch = servedEpoch;
      if (state.generation === generation && !state.wanted) {
        state.acceptingPushes = false;
        this.states.delete(serviceName);
      }
    });
    const tracked: Promise<void> = task.finally(() => {
      if (this.unsubscribeTasks.get(serviceName)?.promise === tracked) {
        this.unsubscribeTasks.delete(serviceName);
      }
    });
    this.unsubscribeTasks.set(serviceName, { generation, promise: tracked });
    return tracked;
  }

  private stateFor(serviceName: string): SubscriptionState {
    let state = this.states.get(serviceName);
    if (!state) {
      const parsed = splitGroupedName(serviceName);
      state = {
        serviceName,
        groupName: parsed.groupName,
        wanted: false,
        registered: false,
        epoch: 0,
        generation: 0,
        acceptingPushes: false,
        redoQueued: false,
        hasView: false,
        queue: new ServiceQueue(),
        listenerCount: 0,
      };
      this.states.set(serviceName, state);
    }
    return state;
  }
}

/** Mirrors the proxy's typed-response mapping without depending on it. */
function assertSubscribeSuccess(operation: string, serviceName: string, response: any): void {
  if (response && response.resultCode === 200) return;
  const resultCode = response ? response.resultCode : undefined;
  const errorCode = response ? response.errorCode : undefined;
  const message = response && response.message ? response.message : 'unknown error';
  const text =
    `[NamingSubscriptionManager] ${operation} failed for serviceName=${serviceName}: ` +
    `resultCode=${resultCode}, errorCode=${errorCode}, message=${message}`;
  if (resultCode === 401 || resultCode === 403 || errorCode === 401 || errorCode === 403) {
    throw new NacosAuthError(text, { resultCode, errorCode });
  }
  throw new NacosServerError(text, { resultCode, errorCode });
}
