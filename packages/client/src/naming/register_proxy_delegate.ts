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

import type { NamingTransportClient } from '../remote/rpc_transport_client';
import { NacosConnectionError, NacosValidationError } from '../common/errors';
import { InstanceOptions, NamingLogger, NamingRedoPendingInfo } from './interface';
import { Instance } from './instance';
import { GrpcNamingProxy } from './grpc_proxy';
import { NamingProxy } from './proxy';
import { HostReactor } from './host_reactor';
import { NamingInstanceRegistry, InstanceSetState, instanceKey } from './instance_registry';
import { NamingSubscriptionManager } from './subscription_manager';
import {
  InstanceRedoAction,
  NamingRedoService,
  NamingRedoTarget,
  SubscriptionRedoAction,
} from './redo_service';
import { SubscriptionState } from './subscription_manager';
import { DEFAULT_GROUP, SERVER_PERSISTENT_INSTANCE_BY_GRPC, SERVICE_INFO_SPLITER } from './const';
import { getGroupedName, getGroupName, getServiceName } from './utils';

export interface NamingClientProxyDelegateOptions {
  namespace: string;
  logger: NamingLogger;
  grpcProxy: GrpcNamingProxy;
  /** Persistent registration falls back to this proxy when the gRPC ability is absent. */
  httpProxy?: NamingProxy;
  /**
   * Builds the HTTP fallback on first use. gRPC-only clients avoid creating the
   * legacy proxy, and its endpoint refresh timer, until a persistent instance
   * actually needs the HTTP route.
   */
  createHttpProxy?: () => NamingProxy;
  transport: NamingTransportClient;
  onError?: (error: unknown) => void;
  onRedoPending?: (info: NamingRedoPendingInfo) => void;
  onRedoRestored?: () => void;
  /** Test hook; the public default is `REDO_INTERVAL_MS`. */
  redoIntervalMs?: number;
}

type StateRequest = 'register' | 'deregister';

/**
 * Routes Naming writes, validates arguments, and owns the lifecycle state for
 * gRPC. Ephemeral instances go through the registry and the redo service;
 * persistent instances are sent once and belong to the server (Naming 2).
 */
export class NamingClientProxyDelegate implements NamingRedoTarget {
  private readonly namespace: string;
  private readonly logger: NamingLogger;
  private readonly proxy: GrpcNamingProxy;
  private readonly createHttpProxy: (() => NamingProxy) | null;
  private httpProxy: NamingProxy | null;
  private httpReady = false;
  private readonly transport: NamingTransportClient;
  private readonly registry: NamingInstanceRegistry;
  private readonly subscriptions: NamingSubscriptionManager;
  private readonly redo: NamingRedoService;
  private readonly hostReactor: HostReactor;
  private readonly onError?: (error: unknown) => void;
  private closed = false;

  constructor(options: NamingClientProxyDelegateOptions) {
    this.namespace = options.namespace;
    this.logger = options.logger;
    this.proxy = options.grpcProxy;
    this.httpProxy = options.httpProxy ?? null;
    this.createHttpProxy = options.createHttpProxy ?? null;
    this.transport = options.transport;
    this.onError = options.onError;
    this.registry = new NamingInstanceRegistry();
    this.subscriptions = new NamingSubscriptionManager({
      transport: this.transport,
      namespace: this.namespace,
      logger: this.logger,
      onView: (view, serviceName, epoch) => this.acceptSubscribeView(view, serviceName, epoch),
      onError: (error) => this.emitBackgroundError(error),
      hasUsableView: (serviceName) => this.hostReactor.hasUsableView(serviceName),
    });
    this.hostReactor = new HostReactor({
      serverProxy: this.proxy,
      logger: this.logger,
      transport: 'grpc',
      subscriptionManager: this.subscriptions,
    });
    this.redo = new NamingRedoService({
      transport: this.transport,
      registry: this.registry,
      subscriptions: this.subscriptions,
      target: this,
      logger: this.logger,
      intervalMs: options.redoIntervalMs,
    });
    this.redo.on('redoPending', (info: NamingRedoPendingInfo) => {
      if (options.onRedoPending) options.onRedoPending(info);
    });
    this.redo.on('redoRestored', () => {
      if (options.onRedoRestored) options.onRedoRestored();
    });
    this.redo.on('error', (error) => this.forwardError(error));
    // A push that cannot be decoded still gets an ErrorResponse; keep the
    // background failure visible on the public client (Naming 4.1).
    this.proxy.on('error', (error: unknown) => this.forwardError(error));

    this.proxy.registerPushHandler((view, epoch) => {
      if (!this.subscriptions.acceptsPush(view.name, epoch)) return;
      this.hostReactor.acceptView(view, { source: 'push', epoch });
    });
  }

  get redoService(): NamingRedoService {
    return this.redo;
  }

  get host(): HostReactor {
    return this.hostReactor;
  }

  async ready(): Promise<void> {
    await this.hostReactor.ready();
  }

  start(): void {
    if (this.closed) return;
    this.redo.start();
  }

  async registerInstance(
    serviceName: string,
    instance: Instance | InstanceOptions,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    this.assertOpen();
    this.assertService(serviceName, groupName);
    const normalized = this.normalizeInstance(this.toInstance(instance), groupName);
    const grouped = getGroupedName(serviceName, groupName);
    if (!normalized.ephemeral) {
      await this.sendPersistent('register', grouped, groupName, normalized);
      return;
    }
    const state = this.registry.register(grouped, groupName, normalized);
    try {
      await state.queue.run(() => this.sendState(state, 'register', normalized));
    } catch (error) {
      state.dirty = true;
      throw error;
    }
  }

  async deregisterInstance(
    serviceName: string,
    instance: Instance | InstanceOptions,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    this.assertOpen();
    this.assertService(serviceName, groupName);
    const normalized = this.normalizeInstance(this.toInstance(instance), groupName);
    const grouped = getGroupedName(serviceName, groupName);
    if (!normalized.ephemeral) {
      await this.sendPersistent('deregister', grouped, groupName, normalized);
      return;
    }
    const state = this.registry.deregister(grouped, groupName, normalized);
    try {
      await state.queue.run(() => this.sendState(state, 'deregister', normalized));
    } catch (error) {
      state.dirty = true;
      throw error;
    }
  }

  async batchRegisterInstance(
    serviceName: string,
    instances: Array<Instance | InstanceOptions>,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    this.assertOpen();
    const normalized = this.validateBatch(serviceName, instances, groupName);
    const grouped = getGroupedName(serviceName, groupName);
    const state = this.registry.batchRegister(grouped, groupName, normalized);
    try {
      await state.queue.run(() => this.sendState(state, 'register'));
    } catch (error) {
      state.dirty = true;
      throw error;
    }
  }

  async batchDeregisterInstance(
    serviceName: string,
    instances: Array<Instance | InstanceOptions>,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    this.assertOpen();
    const normalized = this.validateBatch(serviceName, instances, groupName);
    if (normalized.length === 0) {
      throw new NacosValidationError(
        '[NamingClientProxyDelegate] batchDeregisterInstance requires at least one instance',
      );
    }
    const grouped = getGroupedName(serviceName, groupName);
    const state = this.registry.batchDeregister(grouped, groupName, normalized);
    try {
      await state.queue.run(() => this.sendState(state, 'deregister'));
    } catch (error) {
      state.dirty = true;
      throw error;
    }
  }

  /** Applies one redo decision; the redo service owns scheduling and error reporting. */
  async applyInstance(state: InstanceSetState, action: InstanceRedoAction): Promise<void> {
    if (action === 'REGISTER') {
      await this.sendState(state, 'register');
    } else if (action === 'UNREGISTER') {
      await this.sendState(state, 'deregister');
    } else if (action === 'REMOVE') {
      this.registry.remove(state.serviceName);
    }
  }

  async applySubscription(state: SubscriptionState, action: SubscriptionRedoAction): Promise<void> {
    if (action === 'SUBSCRIBE') {
      try {
        await this.subscriptions.subscribeNow(state.serviceName);
      } catch {
        // The subscription manager already reported this failure through
        // onError; do not emit the same background redo failure twice.
      }
    } else if (action === 'UNSUBSCRIBE') {
      await this.subscriptions.unsubscribeNow(state);
    } else if (action === 'REMOVE') {
      this.subscriptions.removeState(state);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.redo.close();
    this.subscriptions.close();
    this.registry.close();
    await this.hostReactor.close();
    await this.proxy.close();
    if (this.httpProxy) {
      await this.httpProxy._close();
    }
  }

  private async sendState(
    state: InstanceSetState,
    mode: StateRequest,
    target?: Instance,
  ): Promise<void> {
    this.assertOpen();
    if (state.closed || this.registry.get(state.serviceName) !== state) return;
    const revision = state.revision;
    const remaining = [...state.desired.values()];
    if (mode === 'register' && remaining.length === 0 && !state.batched) return;
    let removed: Instance | undefined;
    let servedEpoch: number;

    if (state.batched || remaining.length > 1) {
      state.batched = true;
      servedEpoch = await this.proxy.batchRegisterInstances(
        state.serviceName,
        state.groupName,
        remaining,
      );
    } else if (remaining.length === 1) {
      servedEpoch = await this.proxy.registerInstance(
        state.serviceName,
        state.groupName,
        remaining[0],
      );
    } else {
      removed = target || lastRemoval(state);
      if (removed) {
        servedEpoch = await this.proxy.deregisterInstance(
          state.serviceName,
          state.groupName,
          removed,
        );
      } else {
        servedEpoch = await this.proxy.batchRegisterInstances(
          state.serviceName,
          state.groupName,
          [],
        );
      }
    }

    if (
      this.closed ||
      state.closed ||
      this.registry.get(state.serviceName) !== state ||
      servedEpoch !== this.transport.epoch
    ) {
      return;
    }
    state.registered = remaining.length > 0;
    state.epoch = servedEpoch;
    if (revision !== state.revision) return;
    if (removed) {
      state.removal.delete(instanceKey(removed));
    } else {
      state.removal.clear();
    }
    state.dirty = false;
    if (state.desired.size === 0 && state.removal.size === 0) {
      this.registry.remove(state.serviceName);
    }
  }

  private async sendPersistent(
    type: StateRequest,
    grouped: string,
    groupName: string,
    instance: Instance,
  ): Promise<void> {
    this.assertOpen();
    if (this.transport.supports(SERVER_PERSISTENT_INSTANCE_BY_GRPC)) {
      if (type === 'register') {
        await this.proxy.persistentRegister(grouped, groupName, instance);
      } else {
        await this.proxy.persistentDeregister(grouped, groupName, instance);
      }
      return;
    }
    const httpProxy = await this.getHttpProxy();
    this.assertOpen();
    if (type === 'register') {
      await httpProxy.registerService(grouped, groupName, instance);
    } else {
      await httpProxy.deregisterService(grouped, instance);
    }
  }

  /** Creates and readies the HTTP fallback only when a persistent write needs it. */
  private async getHttpProxy(): Promise<NamingProxy> {
    this.assertOpen();
    let proxy = this.httpProxy;
    if (!proxy) {
      if (!this.createHttpProxy) {
        throw new NacosValidationError(
          '[NamingClientProxyDelegate] no HTTP fallback proxy is configured',
        );
      }
      proxy = this.createHttpProxy();
      this.httpProxy = proxy;
    }
    if (!this.httpReady) {
      await proxy.ready();
      this.assertOpen();
      this.httpReady = true;
    }
    return proxy;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new NacosConnectionError('[NamingClientProxyDelegate] client is closed');
    }
  }

  private acceptSubscribeView(view: unknown, serviceName: string, epoch: number): void {
    if (!view || typeof view !== 'object') return;
    const normalized = { ...(view as Record<string, unknown>) } as { name?: string };
    if (!normalized.name) normalized.name = serviceName;
    this.hostReactor.acceptView(normalized, { source: 'subscribe', epoch });
  }

  private emitBackgroundError(error: unknown): void {
    if (this.closed) return;
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn('[NamingClientProxyDelegate] background error: %s', message);
    this.forwardError(error);
  }

  private forwardError(error: unknown): void {
    if (this.closed) return;
    if (this.onError) this.onError(error);
  }

  private assertService(serviceName: string, groupName: string): void {
    if (typeof serviceName !== 'string' || serviceName.trim().length === 0) {
      throw new NacosValidationError('[NamingClientProxyDelegate] serviceName is required');
    }
    if (typeof groupName !== 'string' || groupName.trim().length === 0) {
      throw new NacosValidationError(
        '[NamingClientProxyDelegate] groupName must be a non-empty string',
      );
    }
  }

  private validateBatch(
    serviceName: string,
    instances: Array<Instance | InstanceOptions>,
    groupName: string,
  ): Instance[] {
    this.assertService(serviceName, groupName);
    if (!Array.isArray(instances)) {
      throw new NacosValidationError('[NamingClientProxyDelegate] instances must be an array');
    }
    const normalized = instances.map((instance) => this.toInstance(instance));
    for (const instance of normalized) {
      if (instance.ephemeral !== true) {
        throw new NacosValidationError(
          '[NamingClientProxyDelegate] batch operations accept ephemeral instances only',
        );
      }
    }
    return normalized.map((instance) => this.normalizeInstance(instance, groupName));
  }

  private toInstance(value: Instance | InstanceOptions): Instance {
    if (!value || typeof value !== 'object') {
      throw new NacosValidationError('[NamingClientProxyDelegate] instance is required');
    }
    // The caller may mutate its object after this call; intent and redo must keep
    // an SDK-owned copy, including mutable metadata (NAM-76).
    const instance = new Instance(value);
    const metadata = (value as InstanceOptions).metadata;
    if (metadata && typeof metadata === 'object') {
      instance.metadata = { ...metadata };
    }
    if (typeof instance.ip !== 'string' || instance.ip.length === 0) {
      throw new NacosValidationError('[NamingClientProxyDelegate] instance ip is required');
    }
    if (
      typeof instance.port !== 'number' ||
      !Number.isInteger(instance.port) ||
      instance.port < 1 ||
      instance.port > 65535
    ) {
      throw new NacosValidationError(
        '[NamingClientProxyDelegate] instance port must be an integer between 1 and 65535',
      );
    }
    return instance;
  }

  private normalizeInstance(instance: Instance, groupName: string): Instance {
    const serviceName = instance.serviceName;
    if (typeof serviceName !== 'string' || !serviceName.includes(SERVICE_INFO_SPLITER)) {
      return instance;
    }
    if (getGroupName(serviceName) !== groupName) {
      throw new NacosValidationError(
        `[NamingClientProxyDelegate] wrong group name prefix of instance service name! it should be: ${groupName}, Instance: ${instance}`,
      );
    }
    instance.serviceName = getServiceName(serviceName);
    return instance;
  }
}

function lastRemoval(state: InstanceSetState): Instance | undefined {
  let last: Instance | undefined;
  for (const instance of state.removal.values()) {
    last = instance;
  }
  return last;
}
