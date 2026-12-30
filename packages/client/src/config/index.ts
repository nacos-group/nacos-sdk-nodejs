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

import { DataClient } from './client';
import { checkParameters } from './utils';
import type {
  BaseClient,
  ClientOptions,
  CommonInputOptions,
  ConfigListener,
  UnitOptions,
} from './interface';
import type { ConfigFilter } from './config_filter';
import type { EventEmitter } from 'events';

export type {
  ClientOptions,
  CommonInputOptions,
  UnitOptions,
  ConfigListener,
  ConfigCredentials,
  ConfigCredentialsResult,
  ConfigCredentialsProvider,
  ConfigHttpRequestOptions,
  ConfigHttpResponse,
  ConfigHttpClient,
  ConfigHttpAgentOptions,
  ConfigHttpAgent,
  ConfigResponseDecoder,
} from './interface';
export type { ConfigFilter, ConfigFilterContext } from './config_filter';
export {
  AliyunKmsClient,
  CipherDataKeyMissingError,
  ConfigEncryptionError,
  ConfigEncryptionFilter,
} from './config_encryption_filter';
export type {
  ConfigEncryptionFilterOptions,
  IKmsClient,
  KmsCallOptions,
  KmsClientFactory,
  KmsDataKey,
  KmsKeyDescription,
  KmsKeyMetadata,
} from './config_encryption_filter';

interface ConfigClientRuntime extends EventEmitter {
  options: ClientOptions;
  readonly isReady: boolean;
  readonly isClusterClientLeader?: boolean;
  ready(): Promise<void>;
  ready(callback: (err: Error | null) => void): void;
  ready(result: boolean | Error): void;
  await(event: string): Promise<unknown>;
  await(emitter: EventEmitter, event: string): Promise<unknown>;
  awaitFirst(events: string[]): Promise<{ event: string; args: unknown[] }>;
  awaitFirst(emitter: EventEmitter, events: string[]): Promise<{ event: string; args: unknown[] }>;
  close(): void | Promise<void>;
}

type DataClientConstructor = new (options: ClientOptions) => BaseClient;
type ClusterFactory = (
  clientClass: DataClientConstructor,
  options: { name: string },
) => { create(options: ClientOptions): ConfigClientRuntime };

const Base = require('sdk-base') as new (options?: ClientOptions) => ConfigClientRuntime;

export class NacosConfigClient extends Base implements BaseClient {
  declare protected _client: BaseClient;

  /**
   * Each client owns its runtime. The cluster wrapper is used only when the caller
   * passes `options.cluster` explicitly (SDK Impl Spec §3, Architecture Spec §5).
   */
  constructor(options: ClientOptions = {}) {
    super(options);
    const DataClientClass = this.DataClient;
    const cluster = options.cluster as ClusterFactory | undefined;
    const runtime: ConfigClientRuntime = cluster
      ? cluster(DataClientClass, this.clusterOptions).create(options)
      : (new DataClientClass(options) as unknown as ConfigClientRuntime);
    this._client = runtime as unknown as BaseClient;
    this.delegateRuntimeEvents(runtime);
    runtime.ready((err) => this.ready(err ? err : true));
  }

  protected get DataClient(): DataClientConstructor {
    return DataClient;
  }

  protected get clusterOptions(): { name: string } {
    const rawAddress = this.options.serverAddr ?? this.options.serverList;
    const address =
      this.options.endpoint ||
      (Array.isArray(rawAddress) ? rawAddress.join(',') : rawAddress) ||
      '';
    const namespace = this.options.namespace || 'public';
    const username = this.options.username || '';
    return {
      name: `DiamondClient@${address}@${namespace}@${username}`,
    };
  }

  /**
   * Forwards runtime events (notably `error`) to the public client, matching the
   * event behavior the cluster wrapper used to provide.
   */
  private delegateRuntimeEvents(runtime: ConfigClientRuntime): void {
    if (runtime.listeners('error').length <= 1) {
      runtime.on('error', () => {
        /* the forwarded error is delivered through the public client */
      });
    }
    const forward = runtime.emit.bind(runtime);
    (runtime as any).emit = (...args: unknown[]): boolean => {
      (forward as any)(...args);
      return (this.emit as any)(...args);
    };
  }

  get isClusterClientLeader(): boolean | undefined {
    return (this._client as any).isClusterClientLeader;
  }

  /**
   * 订阅
   * @param {Object} reg
   *   - {String} dataId - id of the data you want to subscribe
   *   - {String} [group] - group name of the data
   *   - {String} [unit] - which unit you want to connect, default is current unit
   * @param {Function} listener - listener
   * @return {DiamondClient} self
   */
  subscribe(reg: CommonInputOptions, listener: ConfigListener): this {
    const { dataId, group } = reg;
    checkParameters(dataId, group);
    this._client.subscribe(reg, listener);
    return this;
  }

  /**
   * 退订
   * @param {Object} reg
   *   - {String} dataId - id of the data you want to subscribe
   *   - {String} [group] - group name of the data
   *   - {String} [unit] - which unit you want to connect, default is current unit
   * @param {Function} listener - listener
   * @return {DiamondClient} self
   */
  unSubscribe(reg: CommonInputOptions, listener?: ConfigListener): this {
    const { dataId, group } = reg;
    checkParameters(dataId, group);
    this._client.unSubscribe(reg, listener);
    return this;
  }

  /**
   * 获取当前机器所在机房
   * @return {String} currentUnit
   */
  async getCurrentUnit(): Promise<string> {
    return await this._client.getCurrentUnit();
  }

  /**
   * 获取所有单元信息
   * @return {Array} units
   */
  async getAllUnits(): Promise<string[]> {
    return await this._client.getAllUnits();
  }

  /**
   * 查询租户下的所有的配置
   * @return {Array} config
   */
  async getConfigs(): Promise<null> {
    return await this._client.getConfigs();
  }

  /**
   * 获取配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   * @return {String} value
   */
  async getConfig(dataId: string, group: string, options?: UnitOptions): Promise<string | null> {
    checkParameters(dataId, group);
    return await this._client.getConfig(dataId, group, options);
  }

  /**
   * 发布配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {Object} options
   *   - {Stirng} unit - which unit you want to connect, default is current unit
   * @return {Boolean} success
   */
  async publishSingle(
    dataId: string,
    group: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    checkParameters(dataId, group);
    return await this._client.publishSingle(dataId, group, content, options);
  }

  /**
   * 以 CAS 方式发布配置，仅当服务端当前配置的 md5 与 casMd5 一致时才发布成功
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {String} casMd5 - md5 of the expected current config content
   * @param {Object} [options]
   * @return {Boolean} success
   */
  async publishConfigCas(
    dataId: string,
    group: string,
    content: string,
    casMd5: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    checkParameters(dataId, group);
    return await this._client.publishConfigCas(dataId, group, content, casMd5, options);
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
    return await this._client.remove(dataId, group, options);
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
    return await this._client.batchGetConfig(dataIds, group, options);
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
    return await this._client.batchQuery(dataIds, group, options);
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
    return await this._client.publishToAllUnit(dataId, group, content);
  }

  /**
   * 将配置从所有单元中删除
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @return {Boolean} success
   */
  async removeToAllUnit(dataId: string, group: string): Promise<boolean> {
    checkParameters(dataId, group);
    return await this._client.removeToAllUnit(dataId, group);
  }

  /**
   * Registers a configuration filter on the gRPC transport.
   * Throws NacosUnsupportedError on the HTTP transport.
   * @param {ConfigFilter} filter - filter to register
   */
  addConfigFilter(filter: ConfigFilter): void {
    this._client.addConfigFilter(filter);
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
    return await this._client.publishAggr(dataId, group, datumId, content, options);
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
    return await this._client.removeAggr(dataId, group, datumId, options);
  }

  close(): void {
    return this._client.close();
  }

  protected static get DataClient(): DataClientConstructor {
    return DataClient;
  }
}
