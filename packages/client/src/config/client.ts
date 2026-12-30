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
import {
  BaseClient,
  ClientOptionKeys,
  ClientOptions,
  CommonInputOptions,
  ConfigHttpAgent,
  ConfigHttpClient,
  ConfigListener,
  IClientWorker,
  IConfiguration,
  IServerListManager,
  ISnapshot,
  UnitOptions,
} from './interface';
import { ServerListManager } from './server_list_mgr';
import { ClientWorker } from './client_worker';
import { Snapshot } from './snapshot';
import { CURRENT_UNIT, DEFAULT_OPTIONS } from './const';

import { checkParameters } from './utils';
import { HttpAgent } from './http_agent';
import { Configuration } from './configuration';
import { GrpcConfigProxy } from './grpc_config_proxy';
import { ConfigPipeline } from './config_pipeline';
import type { ConfigFilter } from './config_filter';
import { GrpcClient } from '../remote/grpc_client';
import { RpcClient } from '../remote/rpc_client';
import { RpcTransportClient } from '../remote/rpc_transport_client';
import { ServerListProvider } from '../remote/server_list';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosLoginResponseError,
  NacosUnsupportedError,
} from '../common/errors';
import { createShutdownSignal, ShutdownSignal } from '../common/shutdown';
import { normalizeCommonOptions, NormalizedCommonOptions } from '../common/options';
import * as path from 'path';

import type SdkBase from 'sdk-base';

const Base: typeof SdkBase = require('sdk-base');

export class DataClient extends Base implements BaseClient {
  declare options: ClientOptions & { configuration: IConfiguration };
  private clients: Map<string, IClientWorker>;
  private configuration: IConfiguration;
  protected snapshot: ISnapshot;
  protected serverMgr: IServerListManager | null;
  protected httpAgent: ConfigHttpAgent | null;
  private _transport: 'grpc' | 'http';
  private _serverList: ServerListProvider | null;
  private _grpcConnection: RpcClient | null;
  private _grpcTransportClient: RpcTransportClient | null;
  private _grpcConfigProxy: GrpcConfigProxy | null;
  private _grpcConfigChangedListener:
    ((evt: { dataId: string; group: string; tenant?: string }) => void) | null;
  private _pipeline: ConfigPipeline | null;
  private _closed: boolean;
  private _shutdown: ShutdownSignal;
  private _commonOptions: NormalizedCommonOptions;

  constructor(options: ClientOptions) {
    const rawOptions = options;

    options = Object.assign({}, DEFAULT_OPTIONS, options);
    super(options);
    this.configuration = this.options.configuration = new Configuration(options);
    this._transport = options.transport === 'http' ? 'http' : 'grpc';
    this._commonOptions = normalizeCommonOptions(rawOptions, { transport: this._transport });
    {
      const configuredLogger = (this.options as any).logger || console;
      for (const warning of this._commonOptions.warnings) {
        configuredLogger.warn(`[NacosConfigClient] ${warning}`);
      }
    }
    this._serverList = null;
    this._grpcConnection = null;
    this._grpcTransportClient = null;
    this._grpcConfigProxy = null;
    this._grpcConfigChangedListener = null;
    this._pipeline = null;
    this._closed = false;
    this._shutdown = createShutdownSignal();

    this.snapshot = this.getSnapshot();
    this.snapshot.on('error', (err) => this.throwError(err));

    if (this._transport === 'grpc') {
      // gRPC mode: skip ServerListManager and HttpAgent; set up gRPC stack
      this.serverMgr = null;
      this.httpAgent = null;

      this.configuration.merge({
        snapshot: this.snapshot,
      });

      const logger = (this.options as any).logger || console;
      // gRPC mode: ServerListProvider -> RpcClient -> RpcTransportClient
      this._serverList = new ServerListProvider({
        common: this._commonOptions,
        logger,
      });

      this._grpcConnection = new RpcClient({
        common: this._commonOptions,
        module: 'config',
        logger,
        serverList: this._serverList,
        createGrpcClient: (server: string) => {
          const target = this._serverList!.getGrpcTarget(server);
          if (!target) {
            throw new Error(`No gRPC target for ${server}`);
          }
          return new GrpcClient({
            common: this._commonOptions,
            server: `${target.host}:${target.port}`,
            module: 'config',
            logger,
            // Read at send time so a refreshed token replaces the connection token.
            authHeaders: () => this._grpcConnection!.getAuthHeaders(),
          });
        },
      });

      this._grpcTransportClient = new RpcTransportClient(this._grpcConnection);
      this._grpcConnection.on('error', (err) => this.throwError(err));

      const namespace =
        (this.configuration.get(ClientOptionKeys.NAMESPACE) as string | undefined) ?? 'public';
      this._grpcConfigProxy = new GrpcConfigProxy({
        transportClient: this._grpcTransportClient,
        namespace,
        logger,
      });
      this._grpcConfigProxy.on('error', (err: unknown) => this.throwError(err));
      this._pipeline = new ConfigPipeline({
        transport: this._grpcTransportClient,
        proxy: this._grpcConfigProxy,
        snapshot: this.snapshot,
        namespace,
        snapshotKey: (dataId, group) => this._getSnapshotKey(dataId, group),
        onError: (error) => this.throwError(error),
        onLocalRead: (info) => this.emit('localRead', info),
        logger,
      });

      this._grpcConfigChangedListener = ({ dataId, group, tenant }) => {
        if (this._closed) return;
        // Forward the event for public listeners; the pipeline delivers subscriptions.
        this.emit('configChanged', { dataId, group, tenant });
      };
      this._grpcConfigProxy.on('configChanged', this._grpcConfigChangedListener);
    } else {
      // HTTP mode: original initialization
      this.serverMgr = this.getServerListManager();
      this.serverMgr.on('error', (err) => this.throwError(err));

      const CustomHttpAgent = this.configuration.get(ClientOptionKeys.HTTP_AGENT);
      this.httpAgent = CustomHttpAgent
        ? new CustomHttpAgent({
            configuration: this.configuration,
            shutdownSignal: this._shutdown,
          })
        : new HttpAgent({
            configuration: this.configuration,
            shutdownSignal: this._shutdown,
          });

      this.configuration.merge({
        snapshot: this.snapshot,
        serverMgr: this.serverMgr,
        httpAgent: this.httpAgent,
      });
    }

    this.clients = new Map();

    if (this._transport === 'grpc') {
      void this._initializeGrpc();
    } else {
      this.ready(true);
    }
  }

  /**
   * Starts the gRPC runtime in the background.
   * Rejected credentials reject ready() and stop the runtime; an unreachable server
   * emits `error`, resolves ready() and keeps reconnecting (SDK Impl Spec §3.1).
   */
  private async _initializeGrpc(): Promise<void> {
    try {
      if (this._serverList?.mode === 'endpoint') {
        await this._serverList.start();
      }
      await this._grpcConnection!.connect();
      this.ready(true);
    } catch (error) {
      // Rejected credentials and an unusable login payload will not recover by
      // retrying; every other startup failure keeps the reconnect behavior.
      if (error instanceof NacosAuthError || error instanceof NacosLoginResponseError) {
        this._grpcConnection!.close();
        this.ready(error);
        return;
      }
      this.throwError(error);
      this.ready(true);
    }
  }

  get appName(): string | undefined {
    return this.configuration.get(ClientOptionKeys.APPNAME);
  }

  get httpclient(): ConfigHttpClient {
    return this.configuration.get(ClientOptionKeys.HTTPCLIENT);
  }

  /**
   * 获取当前机器所在机房
   * @return {String} currentUnit
   */
  async getCurrentUnit(): Promise<string> {
    if (this._transport === 'grpc' || !this.serverMgr) {
      throw this.legacyUnsupported('getCurrentUnit');
    }
    this._assertOpen();
    return await this.serverMgr.getCurrentUnit();
  }

  /**
   * 获取所有单元信息
   * @return {Array} units
   */
  async getAllUnits(): Promise<string[]> {
    if (this._transport === 'grpc' || !this.serverMgr) {
      throw this.legacyUnsupported('getAllUnits');
    }
    this._assertOpen();
    return await this.serverMgr.fetchUnitLists();
  }

  /**
   * 订阅
   * @param {Object} info
   *   - {String} dataId - id of the data you want to subscribe
   *   - {String} [group] - group name of the data
   *   - {String} [unit] - which unit you want to connect, default is current unit
   * @param {Function} listener - listener
   * @return {DataClient} self
   */
  subscribe(info: CommonInputOptions, listener: ConfigListener): this {
    const { dataId, group } = info;
    checkParameters(dataId, group);
    // 已关闭：subscribe 直接 no-op，不新增订阅、不发起查询或 listen 请求、不注册定时器
    if (this._closed) {
      return this;
    }

    if (this._pipeline) {
      this._pipeline.subscribe(dataId, group, listener);
      return this;
    }

    const client = this.getClient(info);
    client.subscribe({ dataId, group }, listener);
    return this;
  }

  unSubscribe(info: CommonInputOptions, listener?: ConfigListener): this {
    const { dataId, group } = info;
    checkParameters(dataId, group);
    if (this._closed) {
      return this;
    }

    if (this._pipeline) {
      this._pipeline.unSubscribe(dataId, group, listener);
      return this;
    }

    const client = this.getClient(info);
    client.unSubscribe({ dataId, group }, listener);
    return this;
  }

  /**
   * 获取配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   * @return {Promise<String|null>} config content, or null when the config does not exist
   */
  async getConfig(dataId: string, group: string, options?: UnitOptions): Promise<string | null> {
    checkParameters(dataId, group);
    if (this._pipeline) {
      return await this._pipeline.getConfig(dataId, group);
    }
    const client = this.getClient(options);
    return await client.getConfig(dataId, group);
  }

  /**
   * 查询租户下的所有的配置
   * @return {Array} config
   */
  async getConfigs(): Promise<null> {
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('getConfigs');
    }
    const client = this.getClient();
    return await client.getConfigs();
  }

  /**
   * 发布配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   *   - {String} type - config type, e.g., 'text', 'json', 'xml', 'html', 'properties', 'yaml', etc.
   * @return {Boolean} success
   */
  async publishSingle(
    dataId: string,
    group: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    checkParameters(dataId, group);
    if (this._pipeline) {
      return await this._pipeline.publishSingle(dataId, group, content, options && options.type);
    }
    const client = this.getClient(options);
    return await client.publishSingle(dataId, group, content, options);
  }

  /**
   * 以 CAS 方式发布配置，仅当服务端当前配置的 md5 与 casMd5 一致时才发布成功
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {String} casMd5 - md5 of the expected current config content
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   *   - {String} type - config type, e.g., 'text', 'json', 'xml', 'html', 'properties', 'yaml', etc.
   * @return {Boolean} success, false when casMd5 mismatched (gRPC transport)
   */
  async publishConfigCas(
    dataId: string,
    group: string,
    content: string,
    casMd5: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    checkParameters(dataId, group);
    if (this._pipeline) {
      if (!casMd5) {
        throw new Error(
          '[DataClient] publishConfigCas requires casMd5, use getConfig to fetch the current md5',
        );
      }
      return await this._pipeline.publishConfigCas(
        dataId,
        group,
        content,
        casMd5,
        options && options.type,
      );
    }
    this._assertOpen();
    if (!casMd5) {
      throw new Error(
        '[DataClient] publishConfigCas requires casMd5, use getConfig to fetch the current md5',
      );
    }
    const client = this.getClient(options);
    return await client.publishConfigCas(dataId, group, content, casMd5, options);
  }

  /**
   * 删除配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   * @return {Boolean} success
   */
  async remove(dataId: string, group: string, options?: UnitOptions): Promise<boolean> {
    checkParameters(dataId, group);
    if (this._pipeline) {
      return await this._pipeline.remove(dataId, group);
    }
    const client = this.getClient(options);
    return await client.remove(dataId, group);
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version.
   * Nacos server does not support batch configuration retrieval operations.
   * Please use individual getConfig() calls instead.
   * 批量获取配置
   * @param {Array} dataIds - data id array
   * @param {String} group - group name of the data
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   * @return {Array} result
   */
  async batchGetConfig(dataIds: string[], group: string, options?: UnitOptions): Promise<null> {
    checkParameters(dataIds, group);
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('batchGetConfig');
    }
    const client = this.getClient(options);
    return await client.batchGetConfig(dataIds, group);
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version.
   * Nacos server does not support batch query operations.
   * Please use individual query methods instead.
   * 批量查询
   * @param {Array} dataIds - data id array
   * @param {String} group - group name of the data
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   * @return {Object} result
   */
  async batchQuery(dataIds: string[], group: string, options?: UnitOptions): Promise<null> {
    checkParameters(dataIds, group);
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('batchQuery');
    }
    const client = this.getClient(options);
    return await client.batchQuery(dataIds, group);
  }

  /**
   * 将配置发布到所有单元
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @return {Boolean} success
   */
  async publishToAllUnit(dataId: string, group: string, content: string): Promise<boolean> {
    checkParameters(dataId, group);
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('publishToAllUnit');
    }
    const units = await this.getAllUnits();
    await units.map((unit) => this.getClient({ unit }).publishSingle(dataId, group, content));
    return true;
  }

  /**
   * 将配置从所有单元中删除
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @return {Boolean} success
   */
  async removeToAllUnit(dataId: string, group: string): Promise<boolean> {
    checkParameters(dataId, group);
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('removeToAllUnit');
    }
    const units = await this.getAllUnits();
    await units.map((unit) => this.getClient({ unit }).remove(dataId, group));
    return true;
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version
   */
  async publishAggr(
    dataId: string,
    group: string,
    datumId: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    checkParameters(dataId, group, datumId);
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('publishAggr');
    }
    const client = this.getClient(options);
    return await client.publishAggr(dataId, group, datumId, content);
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version
   */
  async removeAggr(
    dataId: string,
    group: string,
    datumId: string,
    options?: UnitOptions,
  ): Promise<null> {
    checkParameters(dataId, group, datumId);
    if (this._transport === 'grpc') {
      throw this.legacyUnsupported('removeAggr');
    }
    const client = this.getClient(options);
    return await client.removeAggr(dataId, group, datumId);
  }

  /**
   * Registers a configuration filter on the gRPC transport.
   * @param {ConfigFilter} filter - filter to register
   */
  addConfigFilter(filter: ConfigFilter): void {
    if (this._transport !== 'grpc' || !this._pipeline) {
      throw new NacosUnsupportedError(
        '[DataClient] addConfigFilter is only supported on the gRPC transport',
      );
    }
    this._pipeline.addConfigFilter(filter);
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._shutdown.stop();
    if (this._pipeline) {
      this._pipeline.close();
    }
    if (this._grpcConfigProxy) {
      if (this._grpcConfigChangedListener) {
        this._grpcConfigProxy.off('configChanged', this._grpcConfigChangedListener);
        this._grpcConfigChangedListener = null;
      }
      this._grpcConfigProxy.close();
    }
    if (this._grpcConnection) {
      this._grpcConnection.close();
    }
    if (this.serverMgr) {
      this.serverMgr.close();
    }
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }

  private legacyUnsupported(method: string): NacosUnsupportedError {
    return new NacosUnsupportedError(
      `[DataClient] ${method} is not supported on the gRPC transport`,
    );
  }

  protected getClient(
    options: { unit?: string; group?: string; dataId?: string } = {},
  ): IClientWorker {
    this._assertOpen();
    if (!options.unit) {
      options.unit = CURRENT_UNIT;
    }
    const { unit } = options;
    let client = this.clients.get(unit);
    if (!client) {
      client = this.getClientWorker(
        Object.assign(
          {},
          {
            configuration: this.configuration.attach({ unit }),
            shutdownSignal: this._shutdown,
          },
        ),
      );
      client.on('error', (err) => {
        this.throwError(err);
      });
      this.clients.set(unit, client);
    }
    return client;
  }

  private _closedError(): NacosConnectionError {
    return new NacosConnectionError('[DataClient] client is closed');
  }

  private _assertOpen(): void {
    if (this._closed) {
      throw this._closedError();
    }
  }

  /**
   * 默认异常处理
   * @param {Error} err - 异常
   * @return {void}
   * @private
   */
  private throwError(err: unknown): void {
    if (err) {
      setImmediate(() => this.emit('error', err));
    }
  }

  /**
   * 供其他包覆盖
   * @param options
   */
  protected getClientWorker(options: {
    configuration: IConfiguration;
    shutdownSignal?: ShutdownSignal;
  }): IClientWorker {
    return new ClientWorker(options);
  }

  protected getServerListManager(): IServerListManager {
    return new ServerListManager(this.options);
  }

  protected getSnapshot(): ISnapshot {
    return new Snapshot(this.options);
  }

  /**
   * 与 ClientWorker.getSnapshotKeyEncoded 一致的快照 key 编码，
   * 保证 HTTP / gRPC 两种传输共享同一份本地缓存与容灾文件。
   */
  private _getSnapshotKey(dataId: string, group: string): string {
    const tenant = this.configuration.get(ClientOptionKeys.NAMESPACE) || 'default_tenant';
    const unit = this.configuration.get(ClientOptionKeys.UNIT) || CURRENT_UNIT;
    return path.join(
      'config',
      encodeURIComponent(unit),
      encodeURIComponent(tenant),
      encodeURIComponent(group),
      encodeURIComponent(dataId),
    );
  }
}
