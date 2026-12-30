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

import type { EventEmitter } from 'events';

interface NamingBase extends EventEmitter {
  options: NacosNamingClientOptions;
  readonly isReady: boolean;
  ready(): Promise<void>;
  ready(flag: boolean | Error): void;
  ready(callback: (err: Error | null) => void): void;
  await(event: string): Promise<unknown>;
  await(emitter: EventEmitter, event: string): Promise<unknown>;
  awaitFirst(events: string[]): Promise<{ event: string; args: unknown[] }>;
  awaitFirst(emitter: EventEmitter, events: string[]): Promise<{ event: string; args: unknown[] }>;
  close(): Promise<void>;
}

const Base = require('sdk-base') as new (
  options: NacosNamingClientOptions & { initMethod?: string },
) => NamingBase;
const assert = require('assert');

import { GrpcClient } from '../remote/grpc_client';
import { RpcClient } from '../remote/rpc_client';
import { RpcTransportClient } from '../remote/rpc_transport_client';
import { ServerListProvider } from '../remote/server_list';
import { Instance } from './instance';
import { NamingProxy } from './proxy';
import { GrpcNamingProxy } from './grpc_proxy';
import { BeatReactor } from './beat_reactor';
import { HostReactor, filterHostsByClusters } from './host_reactor';
import { NamingClientProxyDelegate } from './register_proxy_delegate';
import {
  NacosNamingClientOptions,
  NamingLogger,
  NamingListener,
  InstanceOptions,
  Host,
  SubscribeInfo,
  BeatInfo,
  NamingRedoPendingInfo,
} from './interface';
import { ServiceInfo } from './service_info';
import { getGroupedName, chooseHostByWeight } from './utils';
import { DEFAULT_GROUP } from './const';
import {
  NacosConnectionError,
  NacosUnsupportedError,
  NacosValidationError,
} from '../common/errors';
import { normalizeCommonOptions, NormalizedCommonOptions } from '../common/options';
import { createShutdownSignal, ShutdownSignal } from '../common/shutdown';

const defaultOptions = {
  namespace: 'public',
};

export class NacosNamingClient extends Base {
  private _serverProxy: NamingProxy | GrpcNamingProxy;
  private _beatReactor: BeatReactor | null;
  private _hostReactor: HostReactor;
  private _delegate: NamingClientProxyDelegate | null;
  private _transport: 'grpc' | 'http';
  private _connection: RpcClient | null;
  private _transportClient: RpcTransportClient | null;
  private _serverList: ServerListProvider | null;
  private _hostReactorErrorHandler: ((err: Error) => void) | null;
  private _commonOptions: NormalizedCommonOptions;
  private readonly _shutdown: ShutdownSignal;

  constructor(options: NacosNamingClientOptions);
  constructor(options: NacosNamingClientOptions = {} as NacosNamingClientOptions) {
    const logger = options.logger === undefined ? console : options.logger;
    assert(logger, '');
    super(Object.assign({}, defaultOptions, options, { logger, initMethod: '_init' }));

    // Default transport is 'grpc'
    this._transport = options.transport || 'grpc';
    this._beatReactor = null;
    this._delegate = null;
    this._connection = null;
    this._transportClient = null;
    this._serverList = null;
    this._hostReactorErrorHandler = null;
    this._shutdown = createShutdownSignal();
    this._commonOptions = normalizeCommonOptions(options, { transport: this._transport });
    for (const warning of this._commonOptions.warnings) {
      this.logger.warn(`[NacosNamingClient] ${warning}`);
    }

    if (this._transport === 'http') {
      // HTTP mode: feed the normalized address choice into the legacy proxy so
      // `serverAddr` and endpoint precedence apply to HTTP as well.
      const httpOptions = Object.assign({}, this.options, {
        serverList: this._commonOptions.servers,
        endpoint: this._commonOptions.endpoint || null,
      });
      const proxy = new NamingProxy(httpOptions, this._shutdown);
      this._serverProxy = proxy;
      this._beatReactor = new BeatReactor({
        serverProxy: proxy,
        logger: this.logger,
      });
      this._hostReactor = new HostReactor({
        serverProxy: proxy,
        logger: this.logger,
      });
    } else {
      // gRPC mode: ServerListProvider -> RpcClient -> RpcTransportClient
      this._serverList = new ServerListProvider({
        common: this._commonOptions,
        logger: this.logger,
      });

      this._connection = new RpcClient({
        common: this._commonOptions,
        module: 'naming',
        logger: this.logger,
        serverList: this._serverList,
        shutdownSignal: this._shutdown,
        createGrpcClient: (server: string) => {
          const target = this._serverList!.getGrpcTarget(server);
          if (!target) {
            throw new Error(`No gRPC target for ${server}`);
          }
          return new GrpcClient({
            common: this._commonOptions,
            server: `${target.host}:${target.port}`,
            module: 'naming',
            logger: this.logger,
            // Read at send time so a refreshed token replaces the connection token.
            authHeaders: () => this._connection!.getAuthHeaders(),
          });
        },
      });

      this._transportClient = new RpcTransportClient(this._connection);
      // A rejected token refresh stops recovery; surface it on the public client.
      this._connection.on('error', (err) => this.emit('error', err));

      const grpcProxy = new GrpcNamingProxy({
        transportClient: this._transportClient,
        namespace: options.namespace || 'public',
        logger: this.logger,
      });
      this._serverProxy = grpcProxy;

      // Persistent instances without the gRPC ability fall back to HTTP. The
      // legacy proxy (and its endpoint refresh timer) is created only on first use.
      const httpOptions = Object.assign({}, this.options, {
        serverList: this._commonOptions.servers,
        endpoint: this._commonOptions.endpoint || null,
      });

      // No BeatReactor or PushReceiver in gRPC mode.
      this._delegate = new NamingClientProxyDelegate({
        namespace: options.namespace || 'public',
        logger: this.logger,
        grpcProxy,
        createHttpProxy: () => new NamingProxy(httpOptions, this._shutdown),
        transport: this._transportClient,
        onError: (error) => this.emit('error', error),
        onRedoPending: (info) => this.emit('redoPending', info),
        onRedoRestored: () => this.emit('redoRestored'),
      });
      this._hostReactor = this._delegate.host;
    }

    // A cold subscription or background refresh failure stays visible on the
    // public client, whichever transport produced it.
    this._hostReactorErrorHandler = (err: Error) => this.emit('error', err);
    this._hostReactor.on('error', this._hostReactorErrorHandler);
  }

  async _init(): Promise<void> {
    if (this._transport === 'grpc' && this._connection) {
      if (this._serverList?.mode === 'endpoint') {
        await this._serverList.start();
      }
      await this._connection.connect();
    }
    if (this._delegate) {
      await this._delegate.ready();
      this._delegate.start();
    } else {
      await this._hostReactor.ready();
    }
  }

  on(event: 'redoPending', listener: (info: NamingRedoPendingInfo) => void): this;
  on(event: 'redoRestored', listener: () => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  once(event: 'redoPending', listener: (info: NamingRedoPendingInfo) => void): this;
  once(event: 'redoRestored', listener: () => void): this;
  once(event: string | symbol, listener: (...args: any[]) => void): this;
  once(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.once(event, listener);
  }

  get logger(): NamingLogger {
    return this.options.logger || console;
  }

  async registerInstance(
    serviceName: string,
    instance: Instance | InstanceOptions,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    if (this._delegate) {
      await this._delegate.registerInstance(serviceName, instance, groupName);
      return;
    }
    if (!(instance instanceof Instance)) {
      instance = new Instance(instance);
    }
    const serviceNameWithGroup = getGroupedName(serviceName, groupName);
    if (this._transport === 'http' && this._beatReactor && instance.ephemeral) {
      const beatInfo: BeatInfo = {
        serviceName: serviceNameWithGroup,
        ip: instance.ip,
        port: instance.port,
        cluster: (instance as Instance).clusterName,
        weight: (instance as Instance).weight,
        metadata: (instance as Instance).metadata,
        scheduled: false,
      };
      this._beatReactor.addBeatInfo(serviceNameWithGroup, beatInfo);
    }
    await this._serverProxy.registerService(serviceNameWithGroup, groupName, instance);
  }

  async deregisterInstance(
    serviceName: string,
    instance: Instance | InstanceOptions,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    if (this._delegate) {
      await this._delegate.deregisterInstance(serviceName, instance, groupName);
      return;
    }
    if (!(instance instanceof Instance)) {
      instance = new Instance(instance);
    }
    const serviceNameWithGroup = getGroupedName(serviceName, groupName);
    if (this._beatReactor) {
      this._beatReactor.removeBeatInfo(serviceNameWithGroup, instance.ip, instance.port);
    }
    await this._serverProxy.deregisterService(serviceNameWithGroup, instance);
  }

  /**
   * Publishes a complete set of ephemeral instances for one service.
   * Batch registration is available on the gRPC transport only.
   */
  async batchRegisterInstance(
    serviceName: string,
    instances: Array<Instance | InstanceOptions>,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    if (!this._delegate) {
      throw new NacosUnsupportedError(
        '[NacosNamingClient] batchRegisterInstance is not supported over HTTP',
      );
    }
    await this._delegate.batchRegisterInstance(serviceName, instances, groupName);
  }

  /**
   * Removes instances from the published set and sends the remaining set.
   * Batch deregistration is available on the gRPC transport only.
   */
  async batchDeregisterInstance(
    serviceName: string,
    instances: Array<Instance | InstanceOptions>,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
    if (!this._delegate) {
      throw new NacosUnsupportedError(
        '[NacosNamingClient] batchDeregisterInstance is not supported over HTTP',
      );
    }
    await this._delegate.batchDeregisterInstance(serviceName, instances, groupName);
  }

  async getAllInstances(
    serviceName: string,
    groupName: string = DEFAULT_GROUP,
    clusters: string = '',
    subscribe: boolean = true,
  ): Promise<Host[]> {
    let serviceInfo: ServiceInfo | null | undefined;
    if (this._transport === 'grpc') {
      this.assertService(serviceName, groupName);
    }
    const serviceNameWithGroup = getGroupedName(serviceName, groupName);
    if (subscribe) {
      serviceInfo = await this._hostReactor.getServiceInfo(serviceNameWithGroup, clusters);
    } else {
      serviceInfo = await this._hostReactor.getServiceInfoDirectlyFromServer(
        serviceNameWithGroup,
        clusters,
      );
    }
    if (!serviceInfo) return [];
    return this.filterClusters(serviceInfo.hosts, clusters);
  }

  async selectInstances(
    serviceName: string,
    groupName: string = DEFAULT_GROUP,
    clusters: string = '',
    healthy: boolean = true,
    subscribe: boolean = true,
  ): Promise<Host[]> {
    let serviceInfo: ServiceInfo | null | undefined;
    if (this._transport === 'grpc') {
      this.assertService(serviceName, groupName);
    }
    const serviceNameWithGroup = getGroupedName(serviceName, groupName);
    if (subscribe) {
      serviceInfo = await this._hostReactor.getServiceInfo(serviceNameWithGroup, clusters);
    } else {
      serviceInfo = await this._hostReactor.getServiceInfoDirectlyFromServer(
        serviceNameWithGroup,
        clusters,
      );
    }
    if (!serviceInfo || !serviceInfo.hosts || !serviceInfo.hosts.length) {
      return [];
    }
    return this.filterClusters(serviceInfo.hosts, clusters).filter((host: Host) => {
      return host.healthy === healthy && host.enabled && host.weight > 0;
    });
  }

  private assertService(serviceName: string, groupName: string): void {
    if (typeof serviceName !== 'string' || serviceName.trim().length === 0) {
      throw new NacosValidationError('[NacosNamingClient] serviceName is required');
    }
    if (typeof groupName !== 'string' || groupName.trim().length === 0) {
      throw new NacosValidationError('[NacosNamingClient] groupName must be a non-empty string');
    }
  }

  /** gRPC caches one all-cluster view, so cluster filters apply locally. */
  private filterClusters(hosts: Host[], clusters: string): Host[] {
    if (this._transport !== 'grpc') return hosts;
    return filterHostsByClusters(hosts, clusters);
  }

  /**
   * Select one healthy instance with weighted random load balancing,
   * aligned with the Java SDK `NamingService#selectOneHealthyInstance`.
   * Returns null when there is no healthy and enabled instance
   * with a positive weight.
   */
  async selectOneHealthyInstance(
    serviceName: string,
    groupName: string = DEFAULT_GROUP,
    clusters: string = '',
    subscribe: boolean = true,
  ): Promise<Host | null> {
    const hosts = await this.selectInstances(serviceName, groupName, clusters, true, subscribe);
    return chooseHostByWeight(hosts);
  }

  async getServerStatus(): Promise<'UP' | 'DOWN'> {
    if (this._shutdown.stopped) {
      throw new NacosConnectionError('[NacosNamingClient] client is closed');
    }
    const isHealthy = await this._serverProxy.serverHealthy();
    return isHealthy ? 'UP' : 'DOWN';
  }

  subscribe(info: string | SubscribeInfo, listener: NamingListener): void {
    if (typeof listener !== 'function') {
      throw new NacosValidationError('[NacosNamingClient] listener must be a function');
    }
    if (typeof info === 'string') {
      info = {
        serviceName: info,
      };
    }
    if (this._transport === 'grpc') {
      this.assertService(
        info.serviceName,
        info.groupName === undefined ? DEFAULT_GROUP : info.groupName,
      );
    }
    const groupName = info.groupName || DEFAULT_GROUP;
    const serviceNameWithGroup = getGroupedName(info.serviceName, groupName);
    this._hostReactor.subscribe(
      {
        serviceName: serviceNameWithGroup,
        clusters: info.clusters || '',
      },
      listener,
    );
  }

  unSubscribe(info: string | SubscribeInfo, listener?: NamingListener): void {
    if (typeof info === 'string') {
      info = {
        serviceName: info,
      };
    }
    if (this._transport === 'grpc') {
      this.assertService(
        info.serviceName,
        info.groupName === undefined ? DEFAULT_GROUP : info.groupName,
      );
    }
    const groupName = info.groupName || DEFAULT_GROUP;
    const serviceNameWithGroup = getGroupedName(info.serviceName, groupName);
    this._hostReactor.unSubscribe(
      {
        serviceName: serviceNameWithGroup,
        clusters: info.clusters || '',
      },
      listener,
    );
  }

  async _close(): Promise<void> {
    // Block new sends and retries synchronously, before cleanup awaits.
    this._shutdown.stop();
    if (this._beatReactor) {
      await this._beatReactor.close();
    }
    if (this._hostReactorErrorHandler) {
      this._hostReactor.removeListener('error', this._hostReactorErrorHandler);
      this._hostReactorErrorHandler = null;
    }
    if (this._delegate) {
      // Stops redo, drops subscriptions and the cache, then removes the push
      // handler before the connection closes.
      await this._delegate.close();
    } else {
      await this._hostReactor.close();
      await this._serverProxy.close();
    }
    if (this._connection) {
      this._connection.close();
    }
  }
}
