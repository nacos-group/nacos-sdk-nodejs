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
  API_ROUTE,
  ClientOptionKeys,
  CommonInputOptions,
  ConfigHttpAgent,
  ConfigListener,
  NacosHttpError,
  IClientWorker,
  IConfiguration,
  ISnapshot,
  SnapshotRecord,
  UnitOptions,
} from './interface';
import { LINE_SEPARATOR, WORD_SEPARATOR } from './const';
import { getMD5String } from './utils';
import * as path from 'path';
import * as is from 'is-type-of';
import type SdkBase from 'sdk-base';
import { readConfigWithFailover, withSnapshotLock } from './disaster_recovery';
import { NacosConnectionError } from '../common/errors';
import type { ShutdownSignal } from '../common/shutdown';

const Base: typeof SdkBase = require('sdk-base');
const gather: <T>(
  tasks: Promise<T>[],
  parallel?: number,
) => Promise<
  ({ isError?: false; value: T } | { isError: true; error: unknown })[]
> = require('co-gather');

interface Subscription {
  dataId: string;
  group: string;
  md5: string | null;
  content: string | null;
  useFailover?: boolean;
  failoverVersion?: number | null;
}

export class ClientWorker extends Base implements IClientWorker {
  private uuid = (Math.random() * 1000).toFixed(0);
  private isClose = false;
  private isLongPulling = false;
  private subscriptions = new Map<string, Subscription>();
  private _shutdownSignal?: ShutdownSignal;
  private _pending = new Set<(err: Error) => void>();
  private _sleepers = new Map<ReturnType<typeof setTimeout>, () => void>();
  protected loggerDomain = 'Nacos';
  private debugPrefix = this.loggerDomain.toLowerCase();
  private debug = require('debug')(
    `${this.debugPrefix}:${process.pid}:ins-${this.uuid}:client_worker`,
  );
  protected apiRoutePath: API_ROUTE = {
    GET: `/v1/cs/configs`,
    BATCH_GET: `/v1/cs/configs`,
    BATCH_QUERY: `/v1/cs/configs`,
    PUBLISH: `/v1/cs/configs`,
    PUBLISH_ALL: `/v1/cs/configs`,
    REMOVE: `/v1/cs/configs`,
    REMOVE_ALL: `/v1/cs/configs`,
    LISTENER: '/v1/cs/configs/listener',
  };
  protected listenerDataKey = 'Listening-Configs';

  constructor(options: { configuration: IConfiguration; shutdownSignal?: ShutdownSignal }) {
    super(options);
    this._shutdownSignal = options.shutdownSignal;
    // 同一个key可能会被多次订阅，避免不必要的 `warning`
    this.setMaxListeners(100);
    this.ready(true);
    this.debug('client worker start');
  }

  private _isClosed(): boolean {
    return this.isClose || this._shutdownSignal?.stopped === true;
  }

  private _closedError(): NacosConnectionError {
    return new NacosConnectionError('[ClientWorker] client is closed');
  }

  private _assertOpen(): void {
    if (this._isClosed()) {
      throw this._closedError();
    }
  }

  private _track<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onClose = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        this._pending.delete(onClose);
        reject(err);
      };
      this._pending.add(onClose);
      promise.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          this._pending.delete(onClose);
          if (this._isClosed()) {
            reject(this._closedError());
            return;
          }
          resolve(value);
        },
        (err) => {
          if (settled) {
            return;
          }
          settled = true;
          this._pending.delete(onClose);
          reject(this._isClosed() ? this._closedError() : err);
        },
      );
    });
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this._isClosed()) {
        resolve();
        return;
      }
      const sleeper: { handle?: ReturnType<typeof setTimeout> } = {};
      const finish = () => {
        if (sleeper.handle !== undefined) {
          this._sleepers.delete(sleeper.handle);
        }
        resolve();
      };
      const handle = setTimeout(finish, ms);
      sleeper.handle = handle;
      handle.unref?.();
      this._sleepers.set(handle, finish);
    });
  }

  private _emitListener(key: string, content: string | null): void {
    setImmediate(() => {
      if (!this._isClosed()) {
        this.emit(key, content);
      }
    });
  }

  get configuration(): IConfiguration {
    return this.options.configuration;
  }

  get appName(): string | undefined {
    return this.configuration.get(ClientOptionKeys.APPNAME);
  }

  get snapshot(): ISnapshot {
    return this.configuration.get(ClientOptionKeys.SNAPSHOT);
  }

  get unit(): string {
    return this.configuration.get(ClientOptionKeys.UNIT);
  }

  get httpAgent(): ConfigHttpAgent {
    return this.configuration.get(ClientOptionKeys.HTTP_AGENT);
  }

  get namespace(): string | undefined {
    return this.configuration.get(ClientOptionKeys.NAMESPACE);
  }

  get defaultEncoding(): string {
    return this.configuration.get(ClientOptionKeys.DEFAULT_ENCODING) || 'utf8';
  }

  close(): void {
    if (this.isClose) {
      return;
    }
    this.debug(
      'client worker closing, isClose: %s, subscriptions count: %d',
      this.isClose,
      this.subscriptions.size,
    );
    this.isClose = true;
    const closedError = this._closedError();
    for (const reject of [...this._pending]) {
      reject(closedError);
    }
    this._pending.clear();
    for (const [handle, finish] of [...this._sleepers]) {
      clearTimeout(handle);
      finish();
    }
    this._sleepers.clear();
    this.removeAllListeners();
    this.subscriptions.clear();
    this.debug('client worker closed');
  }

  /**
   * 订阅
   * @param {Object} info
   *   - {String} dataId - id of the data you want to subscribe
   *   - {String} [group] - group name of the data
   * @param {Function} listener - listener
   */
  subscribe(info: CommonInputOptions, listener: ConfigListener): this {
    this.debug('calling subscribe, dataId: %s, group: %s', info.dataId, info.group);
    if (this._isClosed()) {
      return this;
    }
    const { dataId, group } = info;
    const key = this.formatKey(info);
    this.on(key, listener);

    let item = this.subscriptions.get(key);
    if (!item) {
      item = {
        dataId,
        group,
        md5: null,
        content: null,
      };
      this.subscriptions.set(key, item);

      (async () => {
        try {
          await this.syncConfigs([item!]);
          if (this._isClosed()) {
            return;
          }
          await this.startLongPulling();
        } catch (err) {
          if (!this._isClosed()) {
            this._error(err);
          }
        }
      })();
    } else if (!is.nullOrUndefined(item.md5)) {
      process.nextTick(() => {
        if (!this._isClosed()) {
          listener(item!.content);
        }
      });
    }
    return this;
  }

  /**
   * 同步配置
   * @param {Array} list - 需要同步的配置列表
   * @return {void}
   */
  private async syncConfigs(list: CommonInputOptions[]): Promise<void> {
    const tasks = list.map(({ dataId, group }) => this.getConfig(dataId, group));
    const results = await gather(tasks, 5);
    if (this._isClosed()) {
      return;
    }
    for (let i = 0, len = results.length; i < len; i++) {
      if (this._isClosed()) {
        return;
      }
      const key = this.formatKey(list[i]);
      const item = this.subscriptions.get(key);
      const result = results[i];
      if (!item) {
        this.debug('item %s not exist', key); // maybe removed by user
        continue;
      }
      if (result.isError) {
        const err: NacosHttpError = new Error(
          `[${this.loggerDomain}#ClientWorker] getConfig failed for dataId: ${item.dataId}, group: ${item.group}, error: ${result.error}`,
        );
        err.name = `${this.loggerDomain}SyncConfigError`;
        err.dataId = item.dataId;
        err.group = item.group;
        this._error(err);
        continue;
      }

      const content = result.value;
      const md5 = getMD5String(content, this.defaultEncoding);
      // 防止应用启动时，并发请求，导致同一个 key 重复触发
      if (item.md5 !== md5) {
        item.md5 = md5;
        item.content = content;
        // 异步化，避免处理逻辑异常影响到 nacos 内部
        // 这里将获取的数据直接事件的方式返回给 subscribe 一开始监听的地方
        this.debug('get new data and callback to listener', item);
        this._emitListener(key, content);
      }
    }
  }

  /**
   * 开启长轮询
   * @return {void}
   * @private
   */
  private async startLongPulling(): Promise<void> {
    // 防止重入
    if (this._isClosed() || this.isLongPulling) {
      return;
    }
    this.isLongPulling = true;

    (async () => {
      try {
        while (!this._isClosed() && this.subscriptions.size > 0) {
          try {
            await this.checkServerConfigInfo();
          } catch (err) {
            if (this._isClosed()) {
              break;
            }
            (err as Error).name = `${this.loggerDomain}LongPullingError`;
            this._error(err);
            await this._sleep(2000);
          }
        }
      } catch (err) {
        if (!this._isClosed()) {
          this._error(err);
        }
      } finally {
        this.isLongPulling = false;
      }
    })();
  }

  private async checkServerConfigInfo(): Promise<void> {
    this.debug('start to check update config list');
    if (this._isClosed() || this.subscriptions.size === 0) {
      return;
    }

    // 每轮先检查本地 failover 文件的创建/删除/变更（对齐 Java SDK checkLocalConfig）
    await this.checkLocalFailover();
    if (this._isClosed()) {
      return;
    }

    const beginTime = Date.now();
    const tenant = this.namespace;
    const probeUpdate: (string | null)[] = [];
    for (const item of this.subscriptions.values()) {
      // 处于 failover 模式的 key 使用本地容灾内容，跳过服务端探测
      // （对齐 Java SDK executeConfigListen: if (cache.isUseLocalConfigInfo()) continue）
      if (item.useFailover) {
        continue;
      }
      const { dataId, group, md5 } = item;
      this.debug(
        'calling startLongPulling(checkServerConfigInfo), dataId: %s, group: %s',
        dataId,
        group,
      );
      probeUpdate.push(dataId, WORD_SEPARATOR);
      probeUpdate.push(group, WORD_SEPARATOR);

      if (tenant) {
        probeUpdate.push(md5, WORD_SEPARATOR);
        probeUpdate.push(tenant, LINE_SEPARATOR);
      } else {
        probeUpdate.push(md5, LINE_SEPARATOR);
      }
    }

    // 所有订阅项都处于本地 failover：本轮无服务端探针，跳过 HTTP listener API；
    // 但仍需 bounded delay，避免 startLongPulling while 循环空转占用 CPU（对齐 Java 无探针时不空转）
    if (probeUpdate.length === 0) {
      await this.waitBeforeNextLocalCheck();
      return;
    }

    const postData: Record<string, string> = {};
    // 开启权限验证后需要携带租户，否则没有权限
    if (tenant) {
      Object.assign(postData, { tenant });
    }
    postData[this.listenerDataKey] = probeUpdate.join('');
    const content = await this.httpAgent.request(this.apiRoutePath.LISTENER, {
      method: 'POST',
      data: postData,
      headers: {
        'Long-Pulling-Timeout': '30000',
      },
      timeout: 40000, // 超时时间比longPullingTimeout稍大一点，避免主动超时异常
    });
    if (this._isClosed()) {
      return;
    }
    this.debug('long pulling takes %ds', (Date.now() - beginTime) / 1000);
    const updateList = this.parseUpdateDataIdResponse(content);
    // 说明这个 id 列表有更新
    if (updateList && updateList.length) {
      this.debug('data has changed and will be sync', updateList);
      // 去同步这个 ip 列表的配置
      await this.syncConfigs(updateList);
    }
  }

  /**
   * failover 全量命中导致本轮无服务端探针时的兜底等待，
   * 防止 startLongPulling while 循环空转占用 CPU。抽成独立方法便于测试替换。
   * @private
   */
  private async waitBeforeNextLocalCheck(): Promise<void> {
    await this._sleep(2000);
  }

  /**
   * 检查所有订阅项的本地 failover 文件状态（对齐 Java SDK checkLocalConfig）：
   * - 文件新建 → 切换到 failover 内容并通知监听器
   * - 文件删除 → 切回服务端配置
   * - 文件变更（mtime 变化）→ 重新加载并通知监听器
   * @private
   */
  private async checkLocalFailover(): Promise<void> {
    for (const [key, item] of this.subscriptions.entries()) {
      if (this._isClosed()) {
        return;
      }
      const failoverKey = this.getSnapshotKeyEncoded(item.dataId, item.group);
      const mtime = await this.snapshot.getFailoverMtime(failoverKey);
      if (this._isClosed()) {
        return;
      }

      if (mtime === null) {
        if (item.useFailover) {
          item.useFailover = false;
          item.failoverVersion = null;
          this.debug(
            '[failover-change] failover file deleted, dataId: %s, group: %s',
            item.dataId,
            item.group,
          );
        }
        continue;
      }

      if (!item.useFailover || item.failoverVersion !== mtime) {
        const content = await this.snapshot.getFailover(failoverKey);
        if (this._isClosed()) {
          return;
        }
        if (content === null) {
          continue;
        }
        const isNew = !item.useFailover;
        item.useFailover = true;
        item.failoverVersion = mtime;
        const md5 = getMD5String(content, this.defaultEncoding);
        if (item.md5 !== md5) {
          item.md5 = md5;
          item.content = content;
          this.debug(
            '[failover-change] failover file %s, dataId: %s, group: %s, md5: %s',
            isNew ? 'created' : 'changed',
            item.dataId,
            item.group,
            md5,
          );
          this._emitListener(key, content);
        }
      }
    }
  }

  // 解析 nacos 返回的 long pulling 结果
  private parseUpdateDataIdResponse(content: string | null): CommonInputOptions[] {
    const updateList: CommonInputOptions[] = [];
    // Preserve decodeURIComponent's legacy coercion if the HTTP response is null.
    decodeURIComponent(content as string)
      .split(LINE_SEPARATOR)
      .forEach((dataIdAndGroup) => {
        if (dataIdAndGroup) {
          const keyArr = dataIdAndGroup.split(WORD_SEPARATOR);
          if (keyArr.length >= 2) {
            const dataId = keyArr[0];
            const group = keyArr[1];
            updateList.push({
              dataId,
              group,
            });
          }
        }
      });
    return updateList;
  }

  /**
   * 退订
   * @param {Object} info
   *   - {String} dataId - id of the data you want to subscribe
   *   - {String} group - group name of the data
   * @param {Function} listener - listener
   */
  unSubscribe(info: CommonInputOptions, listener?: ConfigListener): this {
    if (this._isClosed()) {
      return this;
    }
    const key = this.formatKey(info);
    if (listener) {
      this.removeListener(key, listener);
    } else {
      this.removeAllListeners(key);
    }
    // 没有人订阅了，从长轮询里拿掉
    if (this.listeners(key).length === 0) {
      this.subscriptions.delete(key);
    }
    return this;
  }

  /**
   * 默认异常处理
   * @param {Error} err - 异常
   * @return {void}
   * @private
   */
  _error(err: unknown): void {
    if (err && !this._isClosed()) {
      setImmediate(() => {
        if (!this._isClosed()) {
          this.emit('error', err);
        }
      });
    }
  }

  private formatKey(info: CommonInputOptions): string {
    return `${info.dataId}@${info.group}@${this.unit}`;
  }

  /**
   * Get snapshot key with URL encoding for cross-platform compatibility
   * Encodes special characters (especially ':' for Windows) in group/dataId/tenant/unit
   */
  private getSnapshotKeyEncoded(dataId: string, group: string, tenant?: string): string {
    tenant = tenant || this.namespace || 'default_tenant';
    const encodedUnit = encodeURIComponent(this.unit);
    const encodedTenant = encodeURIComponent(tenant);
    const encodedGroup = encodeURIComponent(group);
    const encodedDataId = encodeURIComponent(dataId);
    return path.join('config', encodedUnit, encodedTenant, encodedGroup, encodedDataId);
  }

  /**
   * Get legacy snapshot key without URL encoding (for backward compatibility)
   * @deprecated Only used for migration fallback
   */
  private getSnapshotKeyLegacy(dataId: string, group: string, tenant?: string): string {
    tenant = tenant || this.namespace || 'default_tenant';
    return path.join('config', this.unit, tenant, group, dataId);
  }

  /**
   * Get snapshot content with transparent backward compatibility
   * - Returns cached content from encoded path if exists
   * - Falls back to legacy path and auto-migrates if encoded path doesn't exist
   * - Subsequent calls will use encoded path directly
   *
   * @param dataId - Configuration data ID
   * @param group - Configuration group name
   * @returns Cached content or null if not found
   */
  private async getSnapshot(dataId: string, group: string): Promise<string | null> {
    const encodedKey = this.getSnapshotKeyEncoded(dataId, group);
    const legacyKey = this.getSnapshotKeyLegacy(dataId, group);

    // 1. Try encoded path first
    let content = await this.snapshot.get(encodedKey);
    this._assertOpen();
    if (content !== null) {
      this.debug('got snapshot from encoded path: %s', encodedKey);
      return content;
    }

    // 2. Fallback to legacy path
    content = await this.snapshot.get(legacyKey);
    this._assertOpen();
    if (content !== null) {
      this.debug('got snapshot from legacy path: %s, migrating to encoded path', legacyKey);

      // 3. Migrate to encoded path (without deleting legacy)
      try {
        await this.snapshot.save(encodedKey, content);
        this.debug('migrated snapshot from legacy to encoded: %s -> %s', legacyKey, encodedKey);
      } catch (err) {
        this.debug('migration failed for key %s@%s: %s', dataId, group, (err as Error).message);
      }
      this._assertOpen();

      return content;
    }

    return null;
  }

  /**
   * 获取配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @return {String} value or null if config exists but is empty
   */
  async getConfig(dataId: string, group: string): Promise<string | null> {
    this._assertOpen();
    this.debug('calling getConfig, dataId: %s, group: %s', dataId, group);
    const key = this.getSnapshotKeyEncoded(dataId, group);
    return await this._track(this._readConfig(dataId, group, key));
  }

  private async _restoreSnapshotRecord(key: string, record: SnapshotRecord | null): Promise<void> {
    if (record === null) {
      await this.snapshot.delete(key);
      return;
    }
    await this.snapshot.saveSnapshotRecord(key, record);
  }

  private async _readConfig(
    dataId: string,
    group: string,
    snapshotKey: string,
  ): Promise<string | null> {
    const result = await readConfigWithFailover({
      snapshotKey,
      snapshot: this.snapshot,
      fetchFromServer: () =>
        this.httpAgent.request(this.apiRoutePath.GET, {
          data: {
            dataId,
            group,
            tenant: this.namespace,
          },
        }),
      readSnapshotFallback: () => this.getSnapshot(dataId, group),
      onServerError: (err) => this._error(err),
      clearSnapshot: async () => {
        // 同时清除 encoded 与 legacy 两种表示，避免 legacy 快照被 getSnapshot 迁回后复活已删除配置
        const legacyKey = this.getSnapshotKeyLegacy(dataId, group);
        const previousEncoded = await this.snapshot.getSnapshotRecord(snapshotKey);
        const previousLegacy = await this.snapshot.getSnapshotRecord(legacyKey);
        this._assertOpen();
        await this.snapshot.delete(snapshotKey);
        await this.snapshot.delete(legacyKey);
        if (this._isClosed()) {
          await this._restoreSnapshotRecord(snapshotKey, previousEncoded);
          await this._restoreSnapshotRecord(legacyKey, previousLegacy);
          throw this._closedError();
        }
      },
      isClosed: () => this._isClosed(),
      closedError: () => this._closedError(),
    });
    // ClientWorker.getConfig 对外仍只返回内容，容灾来源（server/snapshot）不对外暴露
    return result.content;
  }

  /**
   * 查询租户下的所有的配置
   * @return {Array} config
   */
  async getConfigs(): Promise<null> {
    this._assertOpen();
    return null;
  }

  /**
   * 发布配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {Object} [options]
   *   - {String} type - type of the data
   *   - {String} casMd5 - CAS md5 of the expected config content, publish fails when mismatched
   * @return {Boolean} success
   */
  async publishSingle(
    dataId: string,
    group: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    this._assertOpen();
    return await this._track(this._publishSingle(dataId, group, content, options));
  }

  private async _publishSingle(
    dataId: string,
    group: string,
    content: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    const data: { [key: string]: string | undefined } = {
      dataId,
      group,
      content,
      tenant: this.namespace,
      type: options && options.type,
      appName: this.appName,
    };
    // 服务端从请求头读取 casMd5（ConfigController: request.getHeader("casMd5")），
    // 放在表单参数里会被忽略，导致退化为无条件发布
    const headers: { [key: string]: string } = {};
    if (options && options.casMd5) {
      headers.casMd5 = options.casMd5;
    }
    await this.httpAgent.request(this.apiRoutePath.PUBLISH, {
      method: 'POST',
      encode: true,
      data,
      headers,
    });
    this._assertOpen();
    return true;
  }

  /**
   * 以 CAS 方式发布配置，仅当服务端当前配置的 md5 与 casMd5 一致时才发布成功
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @param {String} content - config value
   * @param {String} casMd5 - md5 of the expected current config content
   * @param {Object} [options]
   *   - {String} type - type of the data
   * @return {Boolean} success
   */
  async publishConfigCas(
    dataId: string,
    group: string,
    content: string,
    casMd5: string,
    options?: UnitOptions,
  ): Promise<boolean> {
    this._assertOpen();
    try {
      return await this.publishSingle(dataId, group, content, { ...options, casMd5 });
    } catch (err) {
      if (this._isClosed()) {
        throw this._closedError();
      }
      // casMd5 与服务端当前 md5 不一致时：
      // - 部分版本服务端返回 409 Conflict
      // - Nacos 2.x 返回 500，body 为 "Cas publish fail, server md5 may have changed"
      // 两种情况都属于 CAS 校验失败，与 gRPC 路径一致返回 false
      const isCasConflict =
        err &&
        (/ServerConflictError$/.test((err as NacosHttpError).name) ||
          /cas publish fail/i.test(String((err as NacosHttpError).body || '')));
      if (isCasConflict) {
        this.debug(
          'publishConfigCas failed, casMd5 mismatched, dataId: %s, group: %s',
          dataId,
          group,
        );
        return false;
      }
      throw err;
    }
  }

  /**
   * 删除配置
   * @param {String} dataId - id of the data
   * @param {String} group - group name of the data
   * @return {Boolean} success
   */
  async remove(dataId: string, group: string): Promise<boolean> {
    this._assertOpen();
    return await this._track(this._remove(dataId, group));
  }

  private async _remove(dataId: string, group: string): Promise<boolean> {
    const encodedKey = this.getSnapshotKeyEncoded(dataId, group);
    // 与 getConfig 共用快照锁：远端 remove + 本地清理串行，避免在途 get 晚到后复活快照
    return await withSnapshotLock(this.snapshot, encodedKey, async () => {
      this._assertOpen();
      await this.httpAgent.request(this.apiRoutePath.REMOVE, {
        method: 'DELETE',
        data: {
          dataId,
          group,
          tenant: this.namespace,
        },
        dataAsQueryString: true,
      });
      this._assertOpen();
      // 同步清理本地快照（encoded + legacy），避免服务端已删除的配置残留在缓存里复活
      await this.snapshot.delete(this.getSnapshotKeyEncoded(dataId, group));
      this._assertOpen();
      await this.snapshot.delete(this.getSnapshotKeyLegacy(dataId, group));
      this._assertOpen();
      return true;
    });
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version
   */
  async publishAggr(
    dataId: string,
    group: string,
    datumId: string,
    content: string,
  ): Promise<boolean> {
    this._assertOpen();
    return true;
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version
   */
  async removeAggr(dataId: string, group: string, datumId: string): Promise<null> {
    this._assertOpen();
    return null;
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version.
   * Nacos server does not support batch configuration retrieval operations.
   * Please use individual getConfig() calls instead.
   * 批量获取配置
   * @param {Array} dataIds - data id array
   * @param {String} group - group name of the data
   * @return {Array} result
   */
  async batchGetConfig(dataIds: string[], group: string): Promise<null> {
    this._assertOpen();
    return null;
  }

  /**
   * @deprecated This API is not implemented and will be removed in a future version.
   * Nacos server does not support batch query operations.
   * Please use individual query methods instead.
   * 批量查询
   * @param {Array} dataIds - data id array
   * @param {String} group - group name of the data
   * @return {Object} result
   */
  async batchQuery(dataIds: string[], group: string): Promise<null> {
    this._assertOpen();
    return null;
  }

  // for test
  clearSubscriptions(): void {
    this.subscriptions.clear();
  }
}
