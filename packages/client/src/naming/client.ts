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
import { HostReactor } from './host_reactor';
import {
  NacosNamingClientOptions,
  NamingLogger,
  NamingListener,
  InstanceOptions,
  Host,
  SubscribeInfo,
  BeatInfo,
} from './interface';
import { ServiceInfo } from './service_info';
import { getGroupedName, chooseHostByWeight } from './utils';
import { DEFAULT_GROUP } from './const';
import { normalizeCommonOptions, NormalizedCommonOptions } from '../common/options';

const defaultOptions = {
  namespace: 'public',
};

export class NacosNamingClient extends Base {
  private _serverProxy: NamingProxy | GrpcNamingProxy;
  private _beatReactor: BeatReactor | null;
  private _hostReactor: HostReactor;
  private _transport: 'grpc' | 'http';
  private _connection: RpcClient | null;
  private _transportClient: RpcTransportClient | null;
  private _serverList: ServerListProvider | null;
  private _hostReactorErrorHandler: ((err: Error) => void) | null;
  private _commonOptions: NormalizedCommonOptions;

  constructor(options: NacosNamingClientOptions);
  constructor(options: NacosNamingClientOptions = {} as NacosNamingClientOptions) {
    assert(options.logger, '');
    super(Object.assign({}, defaultOptions, options, { initMethod: '_init' }));

    // Default transport is 'grpc'
    this._transport = options.transport || 'grpc';
    this._beatReactor = null;
    this._connection = null;
    this._transportClient = null;
    this._serverList = null;
    this._hostReactorErrorHandler = null;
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
      const proxy = new NamingProxy(httpOptions);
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
        logger: options.logger,
      });
      this._serverProxy = grpcProxy;

      // No BeatReactor or PushReceiver in gRPC mode
      this._hostReactor = new HostReactor({
        serverProxy: grpcProxy,
        logger: this.logger,
        transport: 'grpc',
      });

      // Wire gRPC server push to HostReactor
      grpcProxy.registerPushHandler((json: string) => {
        this._hostReactor.processServiceJSON(json);
      });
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
    await this._hostReactor.ready();
  }

  get logger(): NamingLogger {
    return this.options.logger;
  }

  async registerInstance(
    serviceName: string,
    instance: Instance | InstanceOptions,
    groupName: string = DEFAULT_GROUP,
  ): Promise<void> {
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
    if (!(instance instanceof Instance)) {
      instance = new Instance(instance);
    }
    const serviceNameWithGroup = getGroupedName(serviceName, groupName);
    if (this._beatReactor) {
      this._beatReactor.removeBeatInfo(serviceNameWithGroup, instance.ip, instance.port);
    }
    await this._serverProxy.deregisterService(serviceNameWithGroup, instance);
  }

  async getAllInstances(
    serviceName: string,
    groupName: string = DEFAULT_GROUP,
    clusters: string = '',
    subscribe: boolean = true,
  ): Promise<Host[]> {
    let serviceInfo: ServiceInfo | null | undefined;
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
    return serviceInfo.hosts;
  }

  async selectInstances(
    serviceName: string,
    groupName: string = DEFAULT_GROUP,
    clusters: string = '',
    healthy: boolean = true,
    subscribe: boolean = true,
  ): Promise<Host[]> {
    let serviceInfo: ServiceInfo | null | undefined;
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
    return serviceInfo.hosts.filter((host: Host) => {
      return host.healthy === healthy && host.enabled && host.weight > 0;
    });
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
    const isHealthy = await this._serverProxy.serverHealthy();
    return isHealthy ? 'UP' : 'DOWN';
  }

  subscribe(info: string | SubscribeInfo, listener: NamingListener): void {
    if (typeof info === 'string') {
      info = {
        serviceName: info,
      };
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
    if (this._beatReactor) {
      await this._beatReactor.close();
    }
    if (this._hostReactorErrorHandler) {
      this._hostReactor.removeListener('error', this._hostReactorErrorHandler);
      this._hostReactorErrorHandler = null;
    }
    await this._hostReactor.close();
    if (this._connection) {
      this._connection.close();
    }
  }
}
