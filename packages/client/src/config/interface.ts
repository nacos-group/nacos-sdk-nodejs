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

import type { CommonClientOptions } from '../common/options';
import type { ConfigFilter } from './config_filter';

/** Receives configuration content, or null when the configuration is absent. */
export type ConfigListener = (content: string | null) => unknown;

/**
 * @description common options
 */
export interface CommonInputOptions {
  dataId: string;
  group: string;
  unit?: string;
}

export interface UnitOptions {
  unit?: string;
  /**
   * Configuration type, e.g., 'text', 'json', 'xml', 'html', 'properties', 'yaml', etc.
   */
  type?: string;
  /**
   * CAS md5 of the expected config content, publish fails when mismatched with server side.
   */
  casMd5?: string;
}

/**
 * @description Diamond client interface
 */
export interface BaseClient extends IClientWorker {
  /**
   * @description 获取当前机器所在机房
   * @returns {Promise<string>} currentUnit
   */
  getCurrentUnit(): Promise<string>;

  /**
   * @description 获取所有单元信息
   */
  getAllUnits(): Promise<string[]>;

  /**
   * 将配置发布到所有单元
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @returns {Promise<boolean>} true | false
   */
  publishToAllUnit(dataId: string, group: string, content: string): Promise<boolean>;

  /**
   * @description 将配置从所有单元中删除
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @returns {Promise<boolean>} true | false
   */
  removeToAllUnit(dataId: string, group: string): Promise<boolean>;

  /**
   * Registers a configuration filter on the gRPC transport.
   * Throws NacosUnsupportedError on the HTTP transport.
   * @param {ConfigFilter} filter - filter to register
   */
  addConfigFilter(filter: ConfigFilter): void;
}

/**
 * 每个 diamond 环境实例
 */
export interface IClientWorker {
  /**
   * @description 获取配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {Object} [options]
   *   - {String} unit - which unit you want to connect, default is current unit
   * @returns {Promise<string>} value
   */
  getConfig(dataId: string, group: string, options?: UnitOptions): Promise<string | null>;

  /**
   * @description 发布配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {Object} [options]
   *   - {String} unit - which unit you want to connect, default is current unit
   *   - {String} type - config type, e.g., 'text', 'json', 'xml', 'html', 'properties', 'yaml', etc.
   * @returns {Promise<boolean>} true | false
   */
  publishSingle(
    dataId: string,
    group: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean>;

  /**
   * @description 以 CAS 方式发布配置，仅当服务端当前配置的 md5 与 casMd5 一致时才发布成功
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {String} casMd5 - md5 of the expected current config content
   * @param {Object} [options]
   *   - {String} unit - which unit you want to connect, default is current unit
   *   - {String} type - config type, e.g., 'text', 'json', 'xml', 'html', 'properties', 'yaml', etc.
   * @returns {Promise<boolean>} true | false
   */
  publishConfigCas(
    dataId: string,
    group: string,
    content: string,
    casMd5: string,
    options?: UnitOptions,
  ): Promise<boolean>;

  /**
   * @description 删除配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {Object} [options]
   *   - {String} unit - which unit you want to connect, default is current unit
   * @return {Promise<boolean>} true | false
   */
  remove(dataId: string, group: string, options?: UnitOptions): Promise<boolean>;

  /**
   * @description 推送聚合数据
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} datumId - id of datum
   * @param {String} content
   * @param {Object} [options]
   *  - {String} unit
   * @returns {Promise<boolean>} true | false
   * @deprecated This API is not implemented and will be removed in a future version
   */
  publishAggr(
    dataId: string,
    group: string,
    datumId: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean>;

  /**
   * @description 删除聚合数据
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} datumId - id of datum
   * @param {Object} [options]
   *  - {String} unit
   * @returns {Promise<boolean>} true | false
   * @deprecated This API is not implemented and will be removed in a future version
   */
  removeAggr(dataId: string, group: string, datumId: string, options?: UnitOptions): Promise<null>;

  /**
   * @description 批量获取配置
   * @param {Array} dataIds - data id array
   * @param {String} group - group name of the data
   * @param {Object} [options]
   *   - {String} unit - which unit you want to connect, default is current unit
   * @returns {Promise<object>} result
   * @deprecated This API is not implemented and will be removed in a future version.
   * Nacos server does not support batch configuration retrieval operations.
   * Please use individual getConfig() calls instead.
   */
  batchGetConfig(dataIds: string[], group: string, options?: UnitOptions): Promise<null>;

  /**
   * @description 批量查询
   * @param {Array} dataIds - data id array
   * @param {String} group - group name of the data
   * @param {Object} [options]
   *   - {String} unit - which unit you want to connect, default is current unit
   * @returns {Promise<object>} result
   * @deprecated This API is not implemented and will be removed in a future version.
   * Nacos server does not support batch query operations.
   * Please use individual query methods instead.
   */
  batchQuery(dataIds: string[], group: string, options?: UnitOptions): Promise<null>;

  /**
   * @description 订阅
   * @param {Object} reg
   *   - {String} dataId - id of the data you want to subscribe
   *   - {String} [group] - group name of the data
   *   - {String} [unit] - which unit you want to connect, default is current unit
   * @param {Function} listener - listener(content: string)
   * @returns {InstanceType} DiamondClient
   */
  subscribe(reg: CommonInputOptions, listener: ConfigListener): this;

  /**
   * @description 取消订阅
   * @param {Object} reg
   *  - {String} dataId - id of the data you want to unsubscribe
   *  - {String} [group] - group name of the data
   *  - {String} [unit] - which unit you want to connect, default is current unit
   * @param {Function} [listener]
   *  - listener(content: string)
   * @returns {InstanceType} DiamondClient
   */
  unSubscribe(reg: CommonInputOptions, listener?: ConfigListener): this;

  /**
   * @description 查询租户下的所有的配置
   */
  getConfigs(): Promise<null>;

  /**
   * @description close connection
   */
  close(): void;

  on(evt: 'error', fn: (err: Error) => void): this;
}

/**
 * 服务列表管理器
 */
export interface IServerListManager {
  /**
   * 获取当前单元
   */
  getCurrentUnit(): Promise<string>;

  /**
   * 获取单元列表
   */
  fetchUnitLists(): Promise<Array<string>>;

  /**
   * 更新当前服务器
   */
  updateCurrentServer(unit?: string): Promise<void>;

  /**
   * 获取一个服务器地址
   * @param unit
   */
  getCurrentServerAddr(unit?: string): Promise<string | undefined>;

  /**
   * @description close connection
   */
  close(): void;

  on(evt: 'error', fn: (err: Error) => void): this;
}

export interface SnapshotRecord {
  content: string;
  encryptedDataKey?: string;
}

/** A failover content file paired with its optional data-key file and change token. */
export interface FailoverRecord {
  content: string;
  encryptedDataKey?: string;
  mtime: number;
  changeToken: string;
}

export interface ISnapshot {
  on(evt: 'error', fn: (err: Error) => void): this;
  cacheDir: string;
  get(key: string): Promise<string | null>;
  save(key: string, value: string | null | undefined): Promise<void>;
  delete(key: string): Promise<void>;
  batchSave(arr: Array<SnapShotData>): Promise<void>;
  /**
   * Read the snapshot content together with its encrypted data key, if present.
   * Readers use the paired record so content and key never cross versions.
   */
  getSnapshotRecord(key: string): Promise<SnapshotRecord | null>;
  /**
   * Persist raw content and its encrypted data key as one paired record.
   * A partial failure leaves the previous complete record usable.
   */
  saveSnapshotRecord(key: string, record: SnapshotRecord): Promise<void>;
  /**
   * 读取用户手工维护的容灾配置（failover），存在则优先于服务端与快照使用
   * @return 内容，文件不存在返回 null
   */
  getFailover(key: string): Promise<string | null>;
  /**
   * 获取 failover 文件的最后修改时间（毫秒），用于探测文件变更
   * @return mtime，文件不存在返回 null
   */
  getFailoverMtime(key: string): Promise<number | null>;
  /**
   * Read the failover content and its optional paired encrypted data key.
   * The change token changes when either the content file or data-key file changes.
   */
  getFailoverRecord(key: string): Promise<FailoverRecord | null>;
}

export interface NacosHttpError extends Error {
  url?: string;
  params?: unknown;
  body?: unknown;
  unit?: string;
  dataId?: string;
  group?: string;
}

export interface SnapShotData {
  key: string;
  value?: string;
}

/** Credential field spellings accepted by the Alibaba Cloud HTTP authentication adapter. */
export interface ConfigCredentials {
  AccessKeyId?: string;
  accessKeyId?: string;
  accessKey?: string;
  AccessKeySecret?: string;
  accessKeySecret?: string;
  secretKey?: string;
  SecurityToken?: string;
  securityToken?: string;
  signatureRegionId?: string;
  Expiration?: string | Date;
  expiration?: string | Date;
}

/** A credential provider may supply JSON, a credential object, or no credentials. */
export type ConfigCredentialsResult = ConfigCredentials | string | null | undefined;

/** Supported function and object forms of a custom Alibaba Cloud credential provider. */
export type ConfigCredentialsProvider =
  | ((
      options: Readonly<ClientOptions>,
    ) => ConfigCredentialsResult | Promise<ConfigCredentialsResult>)
  | { getCredentials(): ConfigCredentialsResult | Promise<ConfigCredentialsResult> }
  | { getCredential(): ConfigCredentialsResult | Promise<ConfigCredentialsResult> }
  | ConfigCredentials;

/** HTTP request fields used by config, address discovery, and credential fetches. */
export interface ConfigHttpRequestOptions {
  method?: string;
  data?: unknown;
  dataType?: 'text';
  headers?: Record<string, string | undefined>;
  timeout?: number;
  rejectUnauthorized?: boolean;
  httpsAgent?: false;
  secureProtocol?: string;
  dataAsQueryString?: boolean;
}

/** Untrusted HTTP response data is narrowed by the response decoder. */
export interface ConfigHttpResponse {
  status?: number;
  statusCode?: number;
  data: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

/** Structural HTTP client accepted in place of urllib. */
export interface ConfigHttpClient {
  request(url: string, options?: ConfigHttpRequestOptions): Promise<ConfigHttpResponse>;
}

/** Options passed to a custom config HTTP agent constructor. */
export interface ConfigHttpAgentOptions {
  configuration: {
    get(key?: string): unknown;
  };
}

/** Domain-level HTTP requests return configuration text, or null for a missing config. */
export interface ConfigHttpAgent {
  request(
    path: string,
    options?: {
      encode?: boolean;
      method?: string;
      data?: Record<string, unknown>;
      timeout?: number;
      headers?: Record<string, string | undefined>;
      unit?: string;
      dataAsQueryString?: boolean;
    },
  ): Promise<string | null>;
}

/** Decodes an HTTP response into the content delivered to reads and listeners. */
export type ConfigResponseDecoder = (
  response: ConfigHttpResponse,
  method: string,
  encoding: string,
) => string | null | Promise<string | null>;

export interface ClientOptions extends CommonClientOptions {
  /** Endpoint host for address discovery mode */
  endpoint?: string;
  /** Server port (default: 8848) */
  serverPort?: number;
  /** Alibaba Cloud namespace */
  namespace?: string;
  /** Alibaba Cloud access key */
  accessKey?: string;
  /** Alibaba Cloud secret key */
  secretKey?: string;
  /** Alibaba Cloud STS security token */
  securityToken?: string;
  /** Alibaba Cloud extended auth AccessKeyId */
  alibabaCloudAccessKeyId?: string;
  /** Alibaba Cloud extended auth AccessKeySecret */
  alibabaCloudAccessKeySecret?: string;
  /** Alibaba Cloud extended auth SecurityToken */
  alibabaCloudSecurityToken?: string;
  /** Alibaba Cloud extended auth Credentials URI */
  alibabaCloudCredentialsUri?: string;
  /** STS temporary credentials JSON */
  securityCredentials?: string | ConfigCredentials;
  /** STS temporary credentials fetch URL */
  securityCredentialsUrl?: string;
  /** ECS RAM role name */
  ramRoleName?: string;
  /** Whether to cache STS temporary credentials */
  cacheSecurityCredentials?: boolean;
  /** Refresh-ahead time (ms) for STS temporary credentials */
  timeToRefreshInMillisecond?: number;
  /** Custom Alibaba Cloud credential provider */
  aliyunCredentialsProvider?: ConfigCredentialsProvider;
  /** Custom Alibaba Cloud extended credential provider */
  alibabaCloudCredentialsProvider?: ConfigCredentialsProvider;
  /** Alibaba Cloud v4 signature region ID */
  signatureRegionId?: string;
  /** HTTP request client, defaults to urllib */
  httpclient?: ConfigHttpClient;
  /** HTTP agent */
  httpAgent?: new (options: ConfigHttpAgentOptions) => ConfigHttpAgent;
  /** Application name (optional) */
  appName?: string;
  /** Whether to use HTTPS */
  ssl?: boolean;
  /** Interval (ms) to re-fetch the server address list */
  refreshInterval?: number;
  /** Request context path */
  contextPath?: string;
  /** Server list cluster name */
  clusterName?: string;
  /** Request timeout in milliseconds */
  requestTimeout?: number;
  /** Request encoding (default: utf8) */
  defaultEncoding?: string;
  /** Direct server address (with port); supports a single address or an array of addresses */
  serverAddr?: string | string[];
  /** Internal unit identifier */
  unit?: string;
  /** Legacy alias for endpoint; will be deprecated */
  nameServerAddr?: string;
  /** Authentication username */
  username?: string;
  /** Authentication password */
  password?: string;
  /** Directory path for local snapshot cache */
  cacheDir?: string;
  /** Custom identity header key */
  identityKey?: string;
  /** Custom identity header value */
  identityValue?: string;
  /** Extra query parameters appended to the endpoint URL, e.g. "param_1=1&param_2=2" */
  endpointQueryParams?: string;
  /** Custom response decoder */
  decodeRes?: ConfigResponseDecoder;
  /** Transport protocol: 'grpc' uses gRPC, 'http' uses HTTP long-polling (default: 'http') */
  transport?: 'grpc' | 'http';
}

export enum ClientOptionKeys {
  ENDPOINT = 'endpoint',
  SERVER_PORT = 'serverPort',
  NAMESPACE = 'namespace',
  ACCESSKEY = 'accessKey',
  SECRETKEY = 'secretKey',
  SECURITY_TOKEN = 'securityToken',
  ALIBABA_CLOUD_ACCESS_KEY_ID = 'alibabaCloudAccessKeyId',
  ALIBABA_CLOUD_ACCESS_KEY_SECRET = 'alibabaCloudAccessKeySecret',
  ALIBABA_CLOUD_SECURITY_TOKEN = 'alibabaCloudSecurityToken',
  ALIBABA_CLOUD_CREDENTIALS_URI = 'alibabaCloudCredentialsUri',
  SECURITY_CREDENTIALS = 'securityCredentials',
  SECURITY_CREDENTIALS_URL = 'securityCredentialsUrl',
  RAM_ROLE_NAME = 'ramRoleName',
  CACHE_SECURITY_CREDENTIALS = 'cacheSecurityCredentials',
  TIME_TO_REFRESH_IN_MILLISECOND = 'timeToRefreshInMillisecond',
  ALIYUN_CREDENTIALS_PROVIDER = 'aliyunCredentialsProvider',
  ALIBABA_CLOUD_CREDENTIALS_PROVIDER = 'alibabaCloudCredentialsProvider',
  SIGNATURE_REGION_ID = 'signatureRegionId',
  HTTPCLIENT = 'httpclient',
  APPNAME = 'appName',
  SSL = 'ssl',
  SNAPSHOT = 'snapshot',
  CACHE_DIR = 'cacheDir',
  NAMESERVERADDR = 'nameServerAddr',
  SERVERADDR = 'serverAddr',
  UNIT = 'unit',
  REFRESH_INTERVAL = 'refreshInterval',
  CONTEXTPATH = 'contextPath',
  CLUSTER_NAME = 'clusterName',
  REQUEST_TIMEOUT = 'requestTimeout',
  HTTP_AGENT = 'httpAgent',
  SERVER_MGR = 'serverMgr',
  DEFAULT_ENCODING = 'defaultEncoding',
  IDENTITY_KEY = 'identityKey',
  IDENTITY_VALUE = 'identityValue',
  DECODE_RES = 'decodeRes',
  ENDPOINT_QUERY_PARAMS = 'endpointQueryParams',
  KMS_CLIENT = 'kmsClient',
  KMS_CLIENT_FACTORY = 'kmsClientFactory',
  KMS_KEY_ID = 'kmsKeyId',
  KMS_ENDPOINT = 'kmsEndpoint',
  KMS_REGION_ID = 'kmsRegionId',
  KMS_CA_FILE_CONTENT = 'kmsCaFileContent',
  KMS_CA_FILE_PATH = 'kmsCaFilePath',
  KMS_CLIENT_KEY_CONTENT = 'kmsClientKeyContent',
  KMS_CLIENT_KEY_FILE_PATH = 'kmsClientKeyFilePath',
  KMS_PASSWORD = 'kmsPassword',
}

export interface IConfiguration {
  merge(config: any): IConfiguration;
  attach(config: any): IConfiguration;
  get(configKey?: ClientOptionKeys): any;
  has(configKey: ClientOptionKeys): boolean;
  set(configKey: ClientOptionKeys, target: any): IConfiguration;
  modify(configKey: ClientOptionKeys, changeHandler: (target: any) => any): IConfiguration;
}

export interface API_ROUTE {
  GET: string;
  BATCH_GET: string;
  BATCH_QUERY: string;
  PUBLISH: string;
  PUBLISH_ALL: string;
  REMOVE: string;
  REMOVE_ALL: string;
  LISTENER: string;
}
