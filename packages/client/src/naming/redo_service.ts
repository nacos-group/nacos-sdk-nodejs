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

import { EventEmitter } from 'events';
import type { NamingTransportClient, NamingConnectionEvent } from '../remote/rpc_transport_client';
import type { NamingLogger, NamingRedoPendingInfo } from './interface';
import { REDO_INTERVAL_MS } from './const';
import type { InstanceSetState } from './instance_registry';
import { NamingInstanceRegistry } from './instance_registry';
import type { SubscriptionState } from './subscription_manager';
import { NamingSubscriptionManager } from './subscription_manager';

export type InstanceRedoAction = 'REGISTER' | 'UNREGISTER' | 'REMOVE' | 'NONE';
export type SubscriptionRedoAction = 'SUBSCRIBE' | 'UNSUBSCRIBE' | 'REMOVE' | 'NONE';

/** The delegate applies one reconcile decision, using the per-service queue. */
export interface NamingRedoTarget {
  applyInstance(state: InstanceSetState, action: InstanceRedoAction): Promise<void>;
  applySubscription(state: SubscriptionState, action: SubscriptionRedoAction): Promise<void>;
}

export interface NamingRedoServiceOptions {
  transport: NamingTransportClient;
  registry: NamingInstanceRegistry;
  subscriptions: NamingSubscriptionManager;
  target: NamingRedoTarget;
  logger: NamingLogger;
  /** Test hook; the public default is `REDO_INTERVAL_MS`. */
  intervalMs?: number;
}

/**
 * Restores ephemeral registrations and subscriptions after a connection change
 * (Naming 6). The timer only reconciles records; requests stay in the per-service
 * queues so redo cannot interleave with application calls.
 */
export class NamingRedoService extends EventEmitter {
  private readonly transport: NamingTransportClient;
  private readonly registry: NamingInstanceRegistry;
  private readonly subscriptions: NamingSubscriptionManager;
  private readonly target: NamingRedoTarget;
  private readonly logger: NamingLogger;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private detachConnection: (() => void) | null = null;
  private closed = false;
  private ticking = false;
  private pendingActive = false;

  constructor(options: NamingRedoServiceOptions) {
    super();
    this.transport = options.transport;
    this.registry = options.registry;
    this.subscriptions = options.subscriptions;
    this.target = options.target;
    this.logger = options.logger;
    this.intervalMs = options.intervalMs ?? REDO_INTERVAL_MS;
  }

  start(): void {
    if (this.closed || this.timer) return;
    this.detachConnection = this.transport.onConnectionChange((event) =>
      this.handleConnectionChange(event),
    );
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.detachConnection) {
      this.detachConnection();
      this.detachConnection = null;
    }
    this.pendingActive = false;
    this.removeAllListeners();
  }

  /** One reconcile pass. Tests call this instead of waiting for the interval. */
  tick(): void {
    if (this.closed || this.ticking || !this.transport.isConnected()) return;
    this.ticking = true;
    try {
      for (const state of this.registry.all()) {
        const action = decideInstanceAction(state);
        if (action === 'NONE' || state.redoQueued || state.closed) continue;
        state.redoQueued = true;
        void state.queue
          .run(async () => {
            if (this.closed || state.closed) return;
            // The application may have changed the set while this task waited in
            // the queue, so the action is decided at execution time.
            const currentAction = decideInstanceAction(state);
            if (currentAction === 'NONE') return;
            await this.target.applyInstance(state, currentAction);
          })
          .catch((error) => this.emitError(error))
          .finally(() => {
            state.redoQueued = false;
            this.maybeRestored();
          });
      }
      for (const state of this.subscriptions.all()) {
        const action = decideSubscriptionAction(
          state,
          this.subscriptions.hasView(state.serviceName),
        );
        if (action === 'NONE' || state.redoQueued) continue;
        state.redoQueued = true;
        // The manager queues its own subscribe/unsubscribe requests on the same
        // per-service queue; wrapping them again here would deadlock the chain.
        void Promise.resolve()
          .then(() => {
            if (this.closed || this.subscriptions.get(state.serviceName) !== state) return;
            const currentAction = decideSubscriptionAction(
              state,
              this.subscriptions.hasView(state.serviceName),
            );
            if (currentAction === 'NONE') return;
            return this.target.applySubscription(state, currentAction);
          })
          .catch((error) => this.emitError(error))
          .finally(() => {
            state.redoQueued = false;
            this.maybeRestored();
          });
      }
      this.maybeRestored();
    } finally {
      this.ticking = false;
    }
  }

  private handleConnectionChange(event: NamingConnectionEvent): void {
    if (this.closed) return;
    if (event.type === 'disconnected') {
      this.registry.markDisconnected(event.epoch);
      this.subscriptions.onConnectionChange(event);
      const info = this.pendingInfo();
      if (info.instances + info.subscriptions > 0 && !this.pendingActive) {
        this.pendingActive = true;
        this.emit('redoPending', info);
      }
      // A reconnect is restored by the next timer run (G-02).
    }
  }

  private pendingInfo(): NamingRedoPendingInfo {
    let instances = 0;
    for (const state of this.registry.all()) {
      if (state.desired.size > 0 && (!state.registered || state.dirty)) {
        instances += 1;
      }
    }
    let subscriptions = 0;
    for (const state of this.subscriptions.all()) {
      if (
        state.wanted &&
        decideSubscriptionAction(state, this.subscriptions.hasView(state.serviceName)) !== 'NONE'
      ) {
        subscriptions += 1;
      }
    }
    return { instances, subscriptions };
  }

  private maybeRestored(): void {
    if (this.closed || !this.pendingActive) return;
    const info = this.pendingInfo();
    if (info.instances + info.subscriptions === 0) {
      this.pendingActive = false;
      this.emit('redoRestored');
    }
  }

  private emitError(error: unknown): void {
    if (this.closed) return;
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn('[NamingRedoService] redo failed: %s', message);
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
  }
}

export function decideInstanceAction(state: InstanceSetState): InstanceRedoAction {
  if (state.desired.size > 0) {
    return !state.registered || state.dirty ? 'REGISTER' : 'NONE';
  }
  return state.registered ? 'UNREGISTER' : 'REMOVE';
}

export function decideSubscriptionAction(
  state: SubscriptionState,
  hasView: boolean = state.hasView,
): SubscriptionRedoAction {
  if (state.wanted) {
    return state.registered && state.acceptingPushes && hasView ? 'NONE' : 'SUBSCRIBE';
  }
  return state.registered ? 'UNSUBSCRIBE' : 'REMOVE';
}
