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

const Base = require('sdk-base');

import { NacosAuthError, NacosServerError } from '../common/errors';
import { NamingTransportClient } from '../remote/rpc_transport_client';

/** Nacos ErrorCode.RESOURCE_CONFLICT, returned when a CAS publish loses the race. */
const RESOURCE_CONFLICT = 20005;

function isCasConflict(response: any): boolean {
  if (!response) {
    return false;
  }
  // Nacos 3.3.0 reports a CAS loss as resultCode/errorCode 500 with this
  // message; 20005 (RESOURCE_CONFLICT) is kept for older/newer servers.
  if (response.errorCode === RESOURCE_CONFLICT) {
    return true;
  }
  return typeof response.message === 'string' && /cas publish fail/i.test(response.message);
}

function toConfigError(
  operation: string,
  dataId: string,
  group: string,
  tenant: string | undefined,
  response: any,
): NacosServerError {
  const resultCode = response ? response.resultCode : undefined;
  const errorCode = response ? response.errorCode : undefined;
  const message = response && response.message ? response.message : 'unknown error';
  const text =
    `[GrpcConfigProxy] ${operation} failed for dataId=${dataId}, group=${group}, ` +
    `tenant=${tenant}: resultCode=${resultCode}, errorCode=${errorCode}, message=${message}`;
  const options = { resultCode, errorCode };
  if (resultCode === 401 || resultCode === 403 || errorCode === 401 || errorCode === 403) {
    return new NacosAuthError(text, options);
  }
  return new NacosServerError(text, options);
}

interface ListenContext {
  dataId: string;
  group: string;
  tenant: string;
  md5: string;
}

/**
 * GrpcConfigProxy provides config operations (get/publish/remove/listen) over gRPC.
 * Emits 'configChanged' event when the server pushes a config change notification.
 */
export class GrpcConfigProxy extends Base {
  private _transportClient: NamingTransportClient;
  private _namespace: string;
  private _logger: any;
  /** key: `${dataId}@@${group}@@${tenant}` → ListenContext */
  private _listenContexts: Map<string, ListenContext>;

  constructor(options: {
    transportClient: NamingTransportClient;
    namespace?: string;
    logger: any;
  }) {
    super({ logger: options.logger });
    this._transportClient = options.transportClient;
    this._namespace = options.namespace || 'public';
    this._logger = options.logger;
    this._listenContexts = new Map();

    // Register server push handler for config change notifications
    this._transportClient.registerServerPushHandler('ConfigChangeNotifyRequest', (request: any) =>
      this._onConfigChangeNotify(request),
    );

    // Re-send all listen contexts on reconnect
    this._transportClient.onReconnect(() => this._onReconnect());
  }

  private _listenKey(dataId: string, group: string, tenant: string): string {
    return `${dataId}@@${group}@@${tenant}`;
  }

  private async _onConfigChangeNotify(request: any): Promise<any> {
    const { dataId, group, tenant, namespace } = request;
    const resolvedTenant = tenant || namespace || this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] ConfigChangeNotifyRequest received: dataId=%s, group=%s, tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    this.emit('configChanged', { dataId, group, tenant: resolvedTenant });
    // Return an ack response
    return { __type: 'ConfigChangeNotifyResponse', resultCode: 200, message: 'success' };
  }

  private async _onReconnect(): Promise<void> {
    this._logger.info(
      '[GrpcConfigProxy] Reconnected, re-sending %d listen contexts',
      this._listenContexts.size,
    );
    if (this._listenContexts.size === 0) return;
    try {
      await this._sendBatchListen(Array.from(this._listenContexts.values()), true);
    } catch (err) {
      this._logger.error(
        '[GrpcConfigProxy] Failed to re-send listen contexts on reconnect: %s',
        (err as Error).message,
      );
    }
  }

  private async _sendBatchListen(contexts: ListenContext[], listen: boolean): Promise<void> {
    if (contexts.length === 0) return;
    const configListenContexts = contexts.map((ctx) => ({
      dataId: ctx.dataId,
      group: ctx.group,
      tenant: ctx.tenant,
      md5: ctx.md5,
    }));
    const request = {
      listen,
      configListenContexts,
    };
    try {
      const response = await this._transportClient.request(request, 'ConfigBatchListenRequest');
      if (response && response.resultCode === 200) {
        return;
      }
      const context = contexts[0];
      throw toConfigError(
        listen ? 'addListener' : 'removeListener',
        context.dataId,
        context.group,
        context.tenant,
        response,
      );
    } catch (err) {
      this._logger.error(
        '[GrpcConfigProxy] ConfigBatchListenRequest failed: %s',
        (err as Error).message,
      );
      throw err;
    }
  }

  /**
   * Get config value via gRPC ConfigQueryRequest.
   */
  async getConfig(dataId: string, group: string, tenant?: string): Promise<string | null> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] getConfig dataId=%s group=%s tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    const request = {
      dataId,
      group,
      tenant: resolvedTenant,
    };
    const response = await this._transportClient.request(request, 'ConfigQueryRequest');
    // 业务语义判定（对齐 Java ConfigQueryResponse）：
    // - resultCode===200：成功，返回内容（允许空串）；
    // - errorCode===300（CONFIG_NOT_FOUND）：服务端确认配置不存在，返回 null；
    // - 其余（400 冲突 / 500 内部错误等）：抛出错误并保留 resultCode/errorCode/message 便于诊断。
    if (response && response.resultCode === 200) {
      return response.content != null ? response.content : '';
    }
    const errorCode = response ? response.errorCode : undefined;
    if (errorCode === 300) {
      return null;
    }
    throw toConfigError('getConfig', dataId, group, resolvedTenant, response);
  }

  /**
   * Publish config via gRPC ConfigPublishRequest.
   */
  async publishSingle(
    dataId: string,
    group: string,
    tenant: string | undefined,
    content: string,
    type?: string,
    casMd5?: string,
  ): Promise<boolean> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] publishSingle dataId=%s group=%s tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    const request: any = {
      dataId,
      group,
      tenant: resolvedTenant,
      content,
    };
    if (type) {
      request.type = type;
    }
    if (casMd5) {
      request.casMd5 = casMd5;
    }
    const response = await this._transportClient.request(request, 'ConfigPublishRequest');
    if (response && response.resultCode === 200) {
      return true;
    }
    // A CAS mismatch is the only failure that resolves false; every other
    // failure is an error (SDK Impl Spec §5.1).
    if (casMd5 && isCasConflict(response)) {
      return false;
    }
    throw toConfigError('publishSingle', dataId, group, resolvedTenant, response);
  }

  /**
   * Remove config via gRPC ConfigRemoveRequest.
   */
  async remove(dataId: string, group: string, tenant?: string): Promise<boolean> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] remove dataId=%s group=%s tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    const request = {
      dataId,
      group,
      tenant: resolvedTenant,
    };
    const response = await this._transportClient.request(request, 'ConfigRemoveRequest');
    if (response && response.resultCode === 200) {
      return true;
    }
    throw toConfigError('remove', dataId, group, resolvedTenant, response);
  }

  /**
   * Add a config listener. Accumulates in listenContexts and sends a ConfigBatchListenRequest.
   */
  async addListener(dataId: string, group: string, md5: string, tenant?: string): Promise<void> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    const key = this._listenKey(dataId, group, resolvedTenant);
    const ctx: ListenContext = { dataId, group, tenant: resolvedTenant, md5 };
    this._listenContexts.set(key, ctx);
    try {
      await this._sendBatchListen([ctx], true);
    } catch (err) {
      this._logger.error('[GrpcConfigProxy] addListener failed: %s', (err as Error).message);
      throw err;
    }
  }

  /**
   * Remove a config listener. Removes from listenContexts and sends a ConfigBatchListenRequest (un-listen).
   */
  async removeListener(dataId: string, group: string, tenant?: string): Promise<void> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    const key = this._listenKey(dataId, group, resolvedTenant);
    const ctx = this._listenContexts.get(key);
    if (!ctx) return;
    this._listenContexts.delete(key);
    try {
      await this._sendBatchListen([ctx], false);
    } catch (err) {
      this._logger.error('[GrpcConfigProxy] removeListener failed: %s', (err as Error).message);
      // Don't re-throw: already removed from local map
    }
  }

  close(): void {
    this._transportClient.removeServerPushHandler('ConfigChangeNotifyRequest');
    this._listenContexts.clear();
  }
}
