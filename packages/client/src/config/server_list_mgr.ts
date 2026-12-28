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
import { Snapshot } from './snapshot';
import {
  ClientOptionKeys,
  ConfigHttpClient,
  ConfigHttpRequestOptions,
  NacosHttpError,
  IConfiguration,
  IServerListManager,
  ISnapshot,
} from './interface';
import { CURRENT_UNIT } from './const';
import * as path from 'path';

import type { EventEmitter } from 'events';

const Base = require('sdk-base') as new (options: {
  configuration: IConfiguration;
}) => EventEmitter & {
  options: { configuration: IConfiguration };
  readonly isReady: boolean;
  ready(): Promise<void>;
  ready(flag: boolean | Error): void;
  ready(callback: (err: Error | null) => void): void;
  await(event: string): Promise<unknown>;
  await(emitter: EventEmitter, event: string): Promise<unknown>;
  awaitFirst(events: string[]): Promise<{ event: string; args: unknown[] }>;
  awaitFirst(emitter: EventEmitter, events: string[]): Promise<{ event: string; args: unknown[] }>;
};
const gather = require('co-gather');
const { random } = require('utility');

interface ServerCacheData {
  hosts: string[];
  index: number;
}

export class ServerListManager extends Base implements IServerListManager {
  private isSync = false;
  private isClosed = false;
  private serverListCache: Map<string, ServerCacheData | null> = new Map(); // unit => { hosts: [ addr1, addr2 ], index }
  private currentUnit = CURRENT_UNIT;
  private isDirectMode = false;
  protected loggerDomain = 'Nacos';
  private debugPrefix = this.loggerDomain.toLowerCase();
  protected debug = require('debug')(`${this.debugPrefix}:${process.pid}:mgr`);
  private currentServerAddrMap = new Map<string, string>();
  private syncTimer: NodeJS.Timeout | null = null;
  private syncResolve: (() => void) | null = null;

  /**
   * 服务地址列表管理器
   *
   * @param {Object} options
   *   - {HttpClient} httpclient - http 客户端
   *   - {Snapshot} [snapshot] - 快照对象
   *   - {String} nameServerAddr - 命名服务器地址 `hostname:port`
   * @constructor
   */
  constructor(options: { configuration: IConfiguration }) {
    super(options);
    this.formatOptions();
    this.syncServers();
    this.ready(true);
  }

  formatOptions() {
    if (this.configuration.has(ClientOptionKeys.ENDPOINT)) {
      this.configuration.modify(ClientOptionKeys.ENDPOINT, (endpoint) => {
        const temp = endpoint.split(':');
        return temp[0] + ':' + (temp[1] || '8080');
      });
    }

    if (this.configuration.has(ClientOptionKeys.SERVERADDR)) {
      this.isDirectMode = true;
      let serverAddrs = this.configuration.get(ClientOptionKeys.SERVERADDR);

      // Support multiple formats: string | string[] | comma-separated string
      if (typeof serverAddrs === 'string') {
        if (serverAddrs.includes(',')) {
          // Comma-separated string: "addr1:port,addr2:port"
          serverAddrs = serverAddrs
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s);
        } else {
          // Single string: "addr:port"
          serverAddrs = [serverAddrs];
        }
      }
      // If already an array, use as-is

      this.serverListCache.set(CURRENT_UNIT, {
        hosts: serverAddrs,
        index: 0,
      });
    }
  }

  get configuration(): IConfiguration {
    return this.options.configuration;
  }

  get snapshot(): ISnapshot {
    if (!this.configuration.has(ClientOptionKeys.SNAPSHOT)) {
      this.configuration.set(ClientOptionKeys.SNAPSHOT, new Snapshot(this.options));
    }
    return this.configuration.get(ClientOptionKeys.SNAPSHOT);
  }

  get httpclient(): ConfigHttpClient {
    return this.configuration.get(ClientOptionKeys.HTTPCLIENT);
  }

  get nameServerAddr(): string {
    if (this.configuration.has(ClientOptionKeys.ENDPOINT)) {
      return this.configuration.get(ClientOptionKeys.ENDPOINT);
    }
    return this.configuration.get(ClientOptionKeys.NAMESERVERADDR);
  }

  get refreshInterval(): number {
    return this.configuration.get(ClientOptionKeys.REFRESH_INTERVAL);
  }

  get contextPath(): string {
    return this.configuration.get(ClientOptionKeys.CONTEXTPATH) || 'nacos';
  }

  get clusterName(): string {
    return this.configuration.get(ClientOptionKeys.CLUSTER_NAME) || 'serverlist';
  }

  get endpointQueryParams() {
    return this.configuration.get(ClientOptionKeys.ENDPOINT_QUERY_PARAMS);
  }

  get requestTimeout(): number {
    return this.configuration.get(ClientOptionKeys.REQUEST_TIMEOUT);
  }

  /**
   * 关闭地址列表服务
   */
  close() {
    this.isClosed = true;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.syncResolve) {
      const resolve = this.syncResolve;
      this.syncResolve = null;
      resolve();
    }
  }

  private waitForNextSync(): Promise<void> {
    return new Promise((resolve) => {
      this.syncResolve = resolve;
      this.syncTimer = setTimeout(() => {
        this.syncTimer = null;
        this.syncResolve = null;
        resolve();
      }, this.refreshInterval);
      this.syncTimer.unref();
    });
  }

  private async request(url: string, options: ConfigHttpRequestOptions): Promise<string> {
    const res = await this.httpclient.request(url, options);
    const { status, data } = res;
    if (status !== 200) {
      const err: NacosHttpError = new Error(
        `[${this.loggerDomain}#ServerListManager] request url: ${url} failed with statusCode: ${status}`,
      );
      err.name = `${this.loggerDomain}ServerResponseError`;
      err.url = url;
      err.params = options;
      err.body = res.data;
      throw err;
    }
    return data as string;
  }

  /*
   * 获取当前机器所在单元
   */
  async getCurrentUnit() {
    return this.currentUnit;
  }

  /**
   * 同步服务器列表
   * @return {void}
   */
  syncServers() {
    if (this.isSync || this.isDirectMode) {
      return;
    }
    this.isSync = true;
    (async () => {
      try {
        while (!this.isClosed) {
          await this.waitForNextSync();
          if (this.isClosed) {
            break;
          }
          const units = Array.from(this.serverListCache.keys());
          this.debug('syncServers for units: %j', units);
          const results = await gather(units.map((unit) => this.fetchServerList(unit)));
          if (this.isClosed) {
            break;
          }
          for (let i = 0, len = results.length; i < len; i++) {
            if (results[i].isError) {
              const err = new Error(results[i].error);
              err.name = `${this.loggerDomain}UpdateServersError`;
              this.emit('error', err);
            }
          }
        }
      } catch (err) {
        if (!this.isClosed) {
          this.emit('error', err);
        }
      } finally {
        // Always reset the flag, whether the loop exits normally or
        // throws, so that subsequent syncServers() calls are not
        // permanently short-circuited.
        this.isSync = false;
      }
    })();
  }

  // 获取某个单元的 server 列表
  async fetchServerList(unit = CURRENT_UNIT): Promise<ServerCacheData | null> {
    if (this.isClosed) {
      return null;
    }
    const key = this.formatKey(unit);
    const url = this.getRequestUrl(unit);
    let hosts: string[] | undefined;
    try {
      let data = await this.request(url, {
        timeout: this.requestTimeout,
        dataType: 'text',
      });
      if (this.isClosed) {
        return null;
      }
      data = data || '';
      hosts = data
        .split('\n')
        .map((host) => host.trim())
        .filter((host) => !!host);
      const length = hosts.length;
      this.debug('got %d hosts, the serverlist is: %j', length, hosts);
      if (!length) {
        const err: NacosHttpError = new Error(
          `[${this.loggerDomain}#ServerListManager] ${this.loggerDomain} return empty hosts`,
        );
        err.name = `${this.loggerDomain}ServerHostEmptyError`;
        err.unit = unit;
        throw err;
      }
      const previous = await this.snapshot.get(key);
      if (this.isClosed) {
        return null;
      }
      await this.snapshot.save(key, JSON.stringify(hosts));
      if (this.isClosed) {
        if (previous === null) {
          await this.snapshot.delete(key);
        } else {
          await this.snapshot.save(key, previous);
        }
        return null;
      }
    } catch (err) {
      if (this.isClosed) {
        return null;
      }
      this.emit('error', err);
      const data = await this.snapshot.get(key);
      if (this.isClosed) {
        return null;
      }
      if (data) {
        try {
          hosts = JSON.parse(data);
        } catch (err) {
          await this.snapshot.delete(key);
          (err as NacosHttpError).name = 'ServerListSnapShotJSONParseError';
          (err as NacosHttpError).unit = unit;
          (err as NacosHttpError & { data?: string }).data = data;
          this.emit('error', err);
        }
      }
    }
    if (this.isClosed) {
      return null;
    }
    if (!hosts || !hosts.length) {
      // 这里主要是为了让后面定时同步可以执行
      this.serverListCache.set(unit, null);
      return null;
    }
    const serverData = {
      hosts,
      index: random(hosts.length),
    };
    this.serverListCache.set(unit, serverData);
    return serverData;
  }

  formatKey(unit: string): string {
    return path.join('server_list', unit);
  }

  // 获取请求 url
  protected getRequestUrl(unit: string): string {
    const endpointQueryParams = this.endpointQueryParams ? `?${this.endpointQueryParams}` : '';
    return `http://${this.nameServerAddr}/${this.contextPath}/${this.clusterName}${endpointQueryParams}`;
  }

  /**
   * 获取单元列表
   * @return {Array} units
   */
  async fetchUnitLists() {
    return [this.currentUnit];
  }

  async updateCurrentServer(unit = CURRENT_UNIT) {
    if (!this.serverListCache.has(unit)) {
      await this.fetchServerList(unit);
    }
    const serverData = this.serverListCache.get(unit);
    if (serverData && serverData.hosts && serverData.hosts.length) {
      let currentHostIndex = serverData.index;
      if (currentHostIndex >= serverData.hosts.length || currentHostIndex < 0) {
        // 超出序号，重头开始循环
        currentHostIndex = 0;
      }
      const currentServer = serverData.hosts[currentHostIndex];
      // Write the next index back to the cache so that retries after a
      // failed request can actually rotate to the next server.
      serverData.index = (currentHostIndex + 1) % serverData.hosts.length;
      this.serverListCache.set(unit, serverData);
      this.currentServerAddrMap.set(unit, currentServer);
    }
  }

  /**
   * 获取某个单元的地址
   * @param {String} unit 单元名，默认为当前单元
   * @return {String} address
   */
  async getCurrentServerAddr(unit = CURRENT_UNIT): Promise<string | undefined> {
    if (!this.currentServerAddrMap.has(unit)) {
      await this.updateCurrentServer(unit);
    }
    return this.currentServerAddrMap.get(unit);
  }

  // for test
  hasServerInCache(serverName: string): boolean {
    return this.serverListCache.has(serverName);
  }

  // for test
  getServerInCache(unit = CURRENT_UNIT) {
    return this.serverListCache.get(unit);
  }

  // for test
  clearServerCache() {
    this.serverListCache.clear();
  }
}
