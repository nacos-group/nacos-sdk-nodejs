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
import { HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_OK, VERSION } from './const';
import {
  ClientOptionKeys,
  ClientOptions,
  ConfigHttpAgent,
  ConfigHttpClient,
  ConfigHttpResponse,
  IConfiguration,
  IServerListManager,
  NacosHttpError,
} from './interface';

type HttpRequestError = NacosHttpError &
  NodeJS.ErrnoException & {
    data?: Record<string, unknown>;
    headers?: Record<string, string | undefined>;
  };
import * as urllib from 'urllib';
import { encodingParams, transformGBKToUTF8 } from './utils';
import * as dns from 'dns';
import { buildConfigAuthHeaders, resolveAliyunCredentialsAsync } from '../auth/config_auth';
import { NacosConnectionError } from '../common/errors';
import type { ShutdownSignal } from '../common/shutdown';

export class HttpAgent {
  options: { configuration: IConfiguration; shutdownSignal?: ShutdownSignal };
  protected loggerDomain = 'Nacos';
  private debugPrefix = this.loggerDomain.toLowerCase();
  private debug = require('debug')(`${this.debugPrefix}:${process.pid}:http_agent`);

  constructor(options: { configuration: IConfiguration; shutdownSignal?: ShutdownSignal }) {
    this.options = options;
  }

  private _isClosed(): boolean {
    return this.options.shutdownSignal?.stopped === true;
  }

  private _closedError(): NacosConnectionError {
    return new NacosConnectionError('[HttpAgent] client is closed');
  }

  private _assertOpen(): void {
    if (this._isClosed()) {
      throw this._closedError();
    }
  }

  get configuration(): IConfiguration {
    return this.options.configuration;
  }

  get serverListMgr(): IServerListManager {
    return this.configuration.get(ClientOptionKeys.SERVER_MGR);
  }

  /**
   * HTTP 请求客户端
   */
  get httpclient(): ConfigHttpClient {
    return (this.configuration.get(ClientOptionKeys.HTTPCLIENT) || urllib) as ConfigHttpClient;
  }

  get unit() {
    return this.configuration.get(ClientOptionKeys.UNIT);
  }

  get secretKey() {
    return this.configuration.get(ClientOptionKeys.SECRETKEY);
  }

  get requestTimeout() {
    return this.configuration.get(ClientOptionKeys.REQUEST_TIMEOUT);
  }

  get accessKey() {
    return this.configuration.get(ClientOptionKeys.ACCESSKEY);
  }

  get ssl() {
    return this.configuration.get(ClientOptionKeys.SSL);
  }

  get serverPort() {
    return this.configuration.get(ClientOptionKeys.SERVER_PORT);
  }

  get contextPath() {
    return this.configuration.get(ClientOptionKeys.CONTEXTPATH) || 'nacos';
  }

  get clusterName() {
    return this.configuration.get(ClientOptionKeys.CLUSTER_NAME) || 'serverlist';
  }

  get defaultEncoding() {
    return this.configuration.get(ClientOptionKeys.DEFAULT_ENCODING) || 'utf8';
  }

  get identityKey() {
    return this.configuration.get(ClientOptionKeys.IDENTITY_KEY);
  }

  get identityValue() {
    return this.configuration.get(ClientOptionKeys.IDENTITY_VALUE);
  }

  get endpointQueryParams() {
    return this.configuration.get(ClientOptionKeys.ENDPOINT_QUERY_PARAMS);
  }

  get decodeRes() {
    return this.configuration.get(ClientOptionKeys.DECODE_RES);
  }

  /**
   * 请求
   * @param {String} path - 请求 path
   * @param {Object} [options] - 参数
   * @return {String} value
   */
  async request(
    path: string,
    options: NonNullable<Parameters<ConfigHttpAgent['request']>[1]> = {},
  ): Promise<string | null> {
    this._assertOpen();
    // 默认为当前单元
    const unit = options.unit || this.unit;
    const ts = String(Date.now());
    const {
      encode = false,
      method = 'GET',
      data,
      timeout = this.requestTimeout,
      headers = {},
      dataAsQueryString = false,
    } = options;

    const endTime = Date.now() + timeout;
    let lastErr: HttpRequestError | undefined;

    if (
      (this.options?.configuration as IConfiguration & { innerConfig?: ClientOptions })?.innerConfig
        ?.username &&
      (this.options?.configuration as IConfiguration & { innerConfig?: ClientOptions })?.innerConfig
        ?.password
    ) {
      (data as Record<string, unknown>).username = (
        this.options.configuration as IConfiguration & { innerConfig: ClientOptions }
      ).innerConfig.username;
      (data as Record<string, unknown>).password = (
        this.options.configuration as IConfiguration & { innerConfig: ClientOptions }
      ).innerConfig.password;
    }
    const credentials = await resolveAliyunCredentialsAsync(this.configuration);
    this._assertOpen();

    // 携带统一的头部信息
    Object.assign(headers, {
      'Client-Version': VERSION,
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf8',
      exConfigInfo: 'true',
      ...buildConfigAuthHeaders(data, credentials, ts),
      ...(this.identityKey ? { [this.identityKey]: this.identityValue } : {}),
    });

    let requestData: Record<string, unknown> | string | undefined = data;
    if (encode) {
      requestData = encodingParams(data as Record<string, unknown>, this.defaultEncoding);
    }

    do {
      this._assertOpen();
      const currentServer = await this.serverListMgr.getCurrentServerAddr(unit);
      this._assertOpen();
      let url = this.getRequestUrl(currentServer) + `${path}`;
      this.debug('request unit: [%s] with url: %s', unit, url);

      try {
        const res = await this.httpclient.request(url, {
          rejectUnauthorized: false,
          httpsAgent: false,
          method,
          data: requestData,
          dataType: 'text',
          headers,
          timeout,
          secureProtocol: 'TLSv1_2_method',
          dataAsQueryString,
        });
        this._assertOpen();
        this.debug('%s %s, got %s, body: %j', method, url, res.status, res.data);
        switch (res.status) {
          case HTTP_OK:
            if (this.decodeRes) {
              return this.decodeRes(res, method, this.defaultEncoding);
            }
            return this.decodeResData(res, method);
          case HTTP_NOT_FOUND:
            return null;
          case HTTP_CONFLICT:
            // JAVA 在外面业务类处理的这个逻辑，应该是需要重试的
            lastErr = new Error(
              `[Client Worker] ${this.loggerDomain} server config being modified concurrently, data: ${JSON.stringify(data)}`,
            );
            lastErr.name = `${this.loggerDomain}ServerConflictError`;
            break;
          default:
            // JAVA 还有一个针对 HTTP_FORBIDDEN 的处理，不过合并到 default 应该也没问题
            lastErr = new Error(
              `${this.loggerDomain} Server Error Status: ${res.status}, url: ${url}, data: ${JSON.stringify(data)}`,
            );
            lastErr.name = `${this.loggerDomain}ServerResponseError`;
            lastErr.body = res.data;
            break;
        }
      } catch (err) {
        if (this._isClosed()) {
          throw this._closedError();
        }
        if ((err as HttpRequestError).code === dns.NOTFOUND) {
          throw err;
        }
        (err as HttpRequestError).url = `${method} ${url}`;
        (err as HttpRequestError).data = data;
        (err as HttpRequestError).headers = headers;
        lastErr = err as HttpRequestError;
      }

      this._assertOpen();
      await this.serverListMgr.updateCurrentServer(unit);
    } while (!this._isClosed() && Date.now() < endTime);

    this._assertOpen();
    throw lastErr;
  }

  // 获取请求 url
  getRequestUrl(currentServer: string | undefined): string {
    let url;
    if (/:/.test(currentServer as string)) {
      url = `http://${currentServer}`;
      if (this.ssl) {
        url = `https://${currentServer}`;
      }
    } else {
      url = `http://${currentServer}:${this.serverPort}`;
      if (this.ssl) {
        url = `https://${currentServer}:${this.serverPort}`;
      }
    }
    return `${url}/${this.contextPath}`;
  }

  decodeResData(res: ConfigHttpResponse, method = 'GET'): string {
    if (
      method === 'GET' &&
      /charset=GBK/.test((res.headers as Record<string, string>)['content-type']) &&
      this.defaultEncoding === 'utf8'
    ) {
      try {
        return transformGBKToUTF8(res.data as string);
      } catch (err) {
        console.error(
          `transform gbk data to utf8 error, msg=${(err as Error & { messager?: string }).messager}`,
        );
        return res.data as string;
      }
    } else {
      return res.data as string;
    }
  }
}
