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
import { getMD5String } from './utils';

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

/** Raw config record returned by ConfigQueryRequest. */
export interface ServerConfigRecord {
  content: string;
  encryptedDataKey?: string;
  type?: string;
  md5: string;
}

/** Raw config record sent in ConfigPublishRequest. */
export interface PublishRecord {
  content: string;
  type?: string;
  encryptedDataKey?: string;
}

/** Listen context entry sent in ConfigBatchListenRequest. */
export interface ListenContext {
  dataId: string;
  group: string;
  tenant: string;
  md5: string;
}

/** Config identity reported as changed by ConfigBatchListenResponse. */
export interface ChangedConfig {
  dataId: string;
  group: string;
  tenant: string;
}

/**
 * GrpcConfigProxy provides config wire operations (query/publish/remove/batchListen) over gRPC.
 * Emits 'configChanged' event when the server pushes a config change notification.
 */
export class GrpcConfigProxy extends Base {
  private _transportClient: NamingTransportClient;
  private _namespace: string;
  private _logger: any;
  private _closed = false;

  constructor(options: {
    transportClient: NamingTransportClient;
    namespace?: string;
    logger: any;
  }) {
    super({ logger: options.logger });
    this._transportClient = options.transportClient;
    this._namespace = options.namespace || 'public';
    this._logger = options.logger;

    // Register server push handler for config change notifications
    this._transportClient.registerServerPushHandler(
      'ConfigChangeNotifyRequest',
      (request: any, epoch?: number) => this._onConfigChangeNotify(request, epoch),
    );
  }

  private currentEpoch(): number {
    const epoch = (this._transportClient as unknown as { epoch?: unknown }).epoch;
    return typeof epoch === 'number' ? epoch : 0;
  }

  private async requestWithEpoch(
    message: any,
    requestType: string,
  ): Promise<{ response: any; epoch: number }> {
    const transport = this._transportClient as unknown as {
      request: (body: any, type: string) => Promise<any>;
      requestWithEpoch?: (body: any, type: string) => Promise<{ body: any; epoch: number }>;
    };
    const prototype = Object.getPrototypeOf(transport) as {
      request?: (body: any, type: string) => Promise<any>;
    } | null;
    const requestOverridden = Boolean(
      prototype?.request && transport.request !== prototype.request,
    );
    if (typeof transport.requestWithEpoch === 'function' && !requestOverridden) {
      const served = await transport.requestWithEpoch(message, requestType);
      return {
        response: served.body,
        epoch: typeof served.epoch === 'number' ? served.epoch : 0,
      };
    }
    const epoch = this.currentEpoch();
    const response = await transport.request(message, requestType);
    return { response, epoch };
  }

  private async _onConfigChangeNotify(request: any, epoch?: number): Promise<any> {
    const requestId = request && request.requestId;
    const ack = {
      __type: 'ConfigChangeNotifyResponse',
      ...(requestId !== undefined ? { requestId } : {}),
      resultCode: 200,
      message: 'success',
    };
    if (this._closed) {
      return ack;
    }
    if (epoch !== undefined && epoch !== this.currentEpoch()) {
      return ack;
    }
    const { dataId, group, tenant, namespace } = request;
    const resolvedTenant = tenant || namespace || this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] ConfigChangeNotifyRequest received: dataId=%s, group=%s, tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    try {
      this.emit('configChanged', {
        dataId,
        group,
        tenant: resolvedTenant,
        ...(epoch !== undefined ? { epoch } : {}),
      });
    } catch (error) {
      this.emitBackgroundError(error);
    }
    // Return an ack response
    return ack;
  }

  private emitBackgroundError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this._logger.warn('[GrpcConfigProxy] background error: %s', message);
    if (this.listenerCount('error') > 0) {
      try {
        this.emit('error', error);
      } catch (listenerError) {
        this._logger.warn(
          '[GrpcConfigProxy] error listener failed: %s',
          listenerError instanceof Error ? listenerError.message : String(listenerError),
        );
      }
    }
  }

  /**
   * Query a config record via gRPC ConfigQueryRequest.
   * Returns null when the server confirms the config is missing (errorCode 300).
   */
  async query(dataId: string, group: string, tenant?: string): Promise<ServerConfigRecord | null> {
    return (await this.queryWithEpoch(dataId, group, tenant)).record;
  }

  /** Query a config record and return the connection epoch that served it. */
  async queryWithEpoch(
    dataId: string,
    group: string,
    tenant?: string,
  ): Promise<{ record: ServerConfigRecord | null; epoch: number }> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] query dataId=%s group=%s tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    const { response, epoch } = await this.requestWithEpoch(
      { dataId, group, tenant: resolvedTenant },
      'ConfigQueryRequest',
    );
    if (response && response.resultCode === 200) {
      const content = response.content != null ? String(response.content) : '';
      return {
        record: {
          content,
          encryptedDataKey: response.encryptedDataKey || undefined,
          type: response.contentType || undefined,
          md5: getMD5String(content),
        },
        epoch,
      };
    }
    if (response && response.errorCode === 300) {
      return { record: null, epoch };
    }
    throw toConfigError('getConfig', dataId, group, resolvedTenant, response);
  }

  /**
   * Publish a config record via gRPC ConfigPublishRequest.
   * The config type and encrypted data key travel in additionMap; the key is
   * sent as an empty string when absent, matching the Nacos 3.3 wire contract.
   */
  async publishSingle(
    dataId: string,
    group: string,
    tenant: string | undefined,
    record: PublishRecord,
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
      content: record.content,
    };
    if (casMd5) {
      request.casMd5 = casMd5;
    }
    const additionMap: Record<string, string> = {};
    if (record.type !== undefined && record.type !== '') {
      additionMap.type = record.type;
    }
    additionMap.encryptedDataKey = record.encryptedDataKey ?? '';
    request.additionMap = additionMap;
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
   * Send a gRPC ConfigBatchListenRequest for the given listen contexts.
   * Returns the configs the server reports as changed.
   */
  async batchListen(contexts: ListenContext[], listen: boolean): Promise<ChangedConfig[]> {
    return (await this.batchListenWithEpoch(contexts, listen)).changed;
  }

  /** Send a batch listen and return the changed configs together with the serving epoch. */
  async batchListenWithEpoch(
    contexts: ListenContext[],
    listen: boolean,
  ): Promise<{ changed: ChangedConfig[]; epoch: number }> {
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
    const { response, epoch } = await this.requestWithEpoch(request, 'ConfigBatchListenRequest');
    if (response && response.resultCode === 200) {
      const changedConfigs: any[] = Array.isArray(response.changedConfigs)
        ? response.changedConfigs
        : [];
      return {
        changed: changedConfigs.map((item) => ({
          dataId: item.dataId != null ? String(item.dataId) : '',
          group: item.group != null ? String(item.group) : '',
          tenant: item.tenant != null ? String(item.tenant) : '',
        })),
        epoch,
      };
    }
    const context = contexts[0];
    throw toConfigError(
      listen ? 'addListener' : 'removeListener',
      context ? context.dataId : '',
      context ? context.group : '',
      context ? context.tenant : undefined,
      response,
    );
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._transportClient.removeServerPushHandler('ConfigChangeNotifyRequest');
  }
}
