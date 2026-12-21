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
    this._transportClient.registerServerPushHandler('ConfigChangeNotifyRequest', (request: any) =>
      this._onConfigChangeNotify(request),
    );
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

  /**
   * Query a config record via gRPC ConfigQueryRequest.
   * Returns null when the server confirms the config is missing (errorCode 300).
   */
  async query(dataId: string, group: string, tenant?: string): Promise<ServerConfigRecord | null> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    this._logger.info(
      '[GrpcConfigProxy] query dataId=%s group=%s tenant=%s',
      dataId,
      group,
      resolvedTenant,
    );
    const response = await this._transportClient.request(
      { dataId, group, tenant: resolvedTenant },
      'ConfigQueryRequest',
    );
    if (response && response.resultCode === 200) {
      const content = response.content != null ? String(response.content) : '';
      return {
        content,
        encryptedDataKey: response.encryptedDataKey || undefined,
        type: response.contentType || undefined,
        md5: getMD5String(content),
      };
    }
    if (response && response.errorCode === 300) {
      return null;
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
    const response = await this._transportClient.request(request, 'ConfigBatchListenRequest');
    if (response && response.resultCode === 200) {
      const changedConfigs: any[] = Array.isArray(response.changedConfigs)
        ? response.changedConfigs
        : [];
      return changedConfigs.map((item) => ({
        dataId: item.dataId != null ? String(item.dataId) : '',
        group: item.group != null ? String(item.group) : '',
        tenant: item.tenant != null ? String(item.tenant) : '',
      }));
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

  // TEMP compatibility until DataClient migrates (Task 9)
  async getConfig(dataId: string, group: string, tenant?: string): Promise<string | null> {
    return (await this.query(dataId, group, tenant))?.content ?? null;
  }

  // TEMP compatibility until DataClient migrates (Task 9)
  async addListener(dataId: string, group: string, md5: string, tenant?: string): Promise<void> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    await this.batchListen([{ dataId, group, tenant: resolvedTenant, md5 }], true);
  }

  // TEMP compatibility until DataClient migrates (Task 9)
  async removeListener(dataId: string, group: string, tenant?: string): Promise<void> {
    const resolvedTenant = tenant != null ? tenant : this._namespace;
    // The server ignores md5 for un-listen requests.
    await this.batchListen([{ dataId, group, tenant: resolvedTenant, md5: '' }], false);
  }

  close(): void {
    this._transportClient.removeServerPushHandler('ConfigChangeNotifyRequest');
  }
}
