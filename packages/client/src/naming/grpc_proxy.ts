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

declare function require(module: string): any;
const Base = require('sdk-base');
const assert = require('assert');

import { NamingTransportClient } from '../remote/rpc_transport_client';
import { NacosAuthError, NacosServerError, NacosValidationError } from '../common/errors';
import { BeatInfo, ServiceListResult, NamingTransport } from './interface';
import { SERVICE_INFO_SPLITER, DEFAULT_GROUP } from './const';
import { getGroupedName, splitGroupedName } from './utils';
import {
  buildBatchRequest,
  buildInstanceRequest,
  buildPersistentRequest,
  buildSubscribeRequest,
} from './request_builder';
import { Instance } from './instance';

export function toNamingError(
  operation: string,
  serviceName: string,
  response: any,
): NacosServerError {
  const resultCode = response ? response.resultCode : undefined;
  const errorCode = response ? response.errorCode : undefined;
  const message = response && response.message ? response.message : 'unknown error';
  const text =
    `[GrpcNamingProxy] ${operation} failed for serviceName=${serviceName}: ` +
    `resultCode=${resultCode}, errorCode=${errorCode}, message=${message}`;
  const options = { resultCode, errorCode };
  if (resultCode === 401 || resultCode === 403 || errorCode === 401 || errorCode === 403) {
    return new NacosAuthError(text, options);
  }
  return new NacosServerError(text, options);
}

export function assertSuccess(operation: string, serviceName: string, response: any): void {
  if (response && response.resultCode === 200) {
    return;
  }
  throw toNamingError(operation, serviceName, response);
}

// gRPC responses carry the plain service name and the group separately, while
// HostReactor keys the cache by the grouped name.
function groupedViewName(si: any, fallbackServiceName: string, fallbackGroupName: string): string {
  const serviceName = si.name || fallbackServiceName;
  if (!serviceName || serviceName.includes(SERVICE_INFO_SPLITER)) {
    return serviceName;
  }
  return getGroupedName(serviceName, si.groupName || fallbackGroupName || DEFAULT_GROUP);
}

function toServiceInfoJson(
  si: any,
  fallbackServiceName: string,
  fallbackGroupName: string,
): string {
  const name = groupedViewName(si, fallbackServiceName, fallbackGroupName);
  return JSON.stringify({
    name,
    dom: name,
    groupName: si.groupName || fallbackGroupName,
    clusters: si.clusters || '',
    cacheMillis: si.cacheMillis || 10000,
    hosts: si.hosts || [],
    lastRefTime: si.lastRefTime || Date.now(),
    checksum: si.checksum || '',
  });
}

/**
 * Sends Naming gRPC requests and owns the push protocol handling. Desired sets,
 * queuing, subscriptions and redo live in their own classes (Naming 2, 5, 6).
 */
export class GrpcNamingProxy extends Base implements NamingTransport {
  private _transportClient: NamingTransportClient;
  private _namespace: string;
  private _logger: any;

  constructor(options: {
    transportClient: NamingTransportClient;
    namespace?: string;
    logger: any;
  }) {
    assert(options.logger, '[GrpcNamingProxy] options.logger is required');
    assert(options.transportClient, '[GrpcNamingProxy] options.transportClient is required');
    super({ logger: options.logger });
    this._transportClient = options.transportClient;
    this._namespace = options.namespace || 'public';
    this._logger = options.logger;
  }

  get logger(): any {
    return this._logger;
  }

  async ready(): Promise<void> {
    // Nothing to initialize for proxy itself; connection is managed externally.
  }

  /** Sends one write and returns the connection epoch that served it. */
  private async requestWithEpoch<Res = any>(
    message: any,
    requestType: string,
  ): Promise<{ body: Res; epoch: number }> {
    if (this._transportClient.requestWithEpoch) {
      return this._transportClient.requestWithEpoch<Res>(message, requestType);
    }
    const epoch = this._transportClient.epoch;
    const body = await this._transportClient.request<Res>(message, requestType);
    return { body, epoch };
  }

  async registerInstance(
    serviceName: string,
    groupName: string,
    instance: Instance,
  ): Promise<number> {
    const { serviceName: plainName, groupName: group } = splitGroupedName(serviceName);
    const { body: response, epoch } = await this.requestWithEpoch(
      buildInstanceRequest(
        'registerInstance',
        this._namespace,
        plainName,
        group || groupName,
        instance,
      ),
      'InstanceRequest',
    );
    assertSuccess('registerInstance', serviceName, response);
    return epoch;
  }

  async deregisterInstance(
    serviceName: string,
    groupName: string,
    instance: Instance,
  ): Promise<number> {
    const { serviceName: plainName, groupName: group } = splitGroupedName(serviceName);
    const { body: response, epoch } = await this.requestWithEpoch(
      buildInstanceRequest(
        'deregisterInstance',
        this._namespace,
        plainName,
        group || groupName,
        instance,
      ),
      'InstanceRequest',
    );
    assertSuccess('deregisterInstance', serviceName, response);
    return epoch;
  }

  /** Registration and deregistration share this complete-set request (Naming 2.2). */
  async batchRegisterInstances(
    serviceName: string,
    groupName: string,
    instances: Instance[],
  ): Promise<number> {
    const { serviceName: plainName, groupName: group } = splitGroupedName(serviceName);
    const { body: response, epoch } = await this.requestWithEpoch(
      buildBatchRequest(this._namespace, plainName, group || groupName, instances),
      'BatchInstanceRequest',
    );
    assertSuccess('batchRegisterInstance', serviceName, response);
    return epoch;
  }

  async persistentRegister(
    serviceName: string,
    groupName: string,
    instance: Instance,
  ): Promise<number> {
    const { serviceName: plainName, groupName: group } = splitGroupedName(serviceName);
    const { body: response, epoch } = await this.requestWithEpoch(
      buildPersistentRequest(
        'registerInstance',
        this._namespace,
        plainName,
        group || groupName,
        instance,
      ),
      'PersistentInstanceRequest',
    );
    assertSuccess('persistentRegisterInstance', serviceName, response);
    return epoch;
  }

  async persistentDeregister(
    serviceName: string,
    groupName: string,
    instance: Instance,
  ): Promise<number> {
    const { serviceName: plainName, groupName: group } = splitGroupedName(serviceName);
    const { body: response, epoch } = await this.requestWithEpoch(
      buildPersistentRequest(
        'deregisterInstance',
        this._namespace,
        plainName,
        group || groupName,
        instance,
      ),
      'PersistentInstanceRequest',
    );
    assertSuccess('persistentDeregisterInstance', serviceName, response);
    return epoch;
  }

  /** One server query without touching the cache or a subscription. */
  async queryView(serviceName: string): Promise<any | null> {
    const { serviceName: svc, groupName: grp } = splitGroupedName(serviceName);
    const response: any = await this._transportClient.request(
      {
        namespace: this._namespace,
        serviceName: svc,
        groupName: grp,
        cluster: '',
        healthyOnly: false,
        udpPort: 0,
      },
      'ServiceQueryRequest',
    );
    assertSuccess('queryView', serviceName, response);
    return response.serviceInfo || null;
  }

  /** The one server subscription per grouped service, over all clusters. */
  async subscribeView(serviceName: string): Promise<any | null> {
    const { serviceName: svc, groupName: grp } = splitGroupedName(serviceName);
    const response: any = await this._transportClient.request(
      buildSubscribeRequest('subscribe', this._namespace, svc, grp),
      'SubscribeServiceRequest',
    );
    assertSuccess('subscribe', serviceName, response);
    return response.serviceInfo || null;
  }

  async unsubscribe(serviceName: string): Promise<void> {
    const { serviceName: svc, groupName: grp } = splitGroupedName(serviceName);
    const response = await this._transportClient.request(
      buildSubscribeRequest('unsubscribe', this._namespace, svc, grp),
      'SubscribeServiceRequest',
    );
    assertSuccess('unsubscribe', serviceName, response);
  }

  // The wrappers below keep the internal transport interface used by HostReactor
  // and the existing integration regressions.

  async registerService(serviceName: string, groupName: string, instance: any): Promise<string> {
    await this.registerInstance(serviceName, groupName, instance);
    return 'ok';
  }

  async deregisterService(serviceName: string, instance: any): Promise<string> {
    const { groupName } = splitGroupedName(serviceName);
    await this.deregisterInstance(serviceName, groupName, instance);
    return 'ok';
  }

  async queryList(
    serviceName: string,
    clusters: string,
    udpPort: number,
    healthyOnly: boolean,
  ): Promise<string> {
    const { serviceName: svc, groupName: grp } = splitGroupedName(serviceName);
    const request = {
      namespace: this._namespace,
      serviceName: svc,
      groupName: grp,
      cluster: clusters,
      healthyOnly,
      udpPort,
    };

    const response: any = await this._transportClient.request(request, 'ServiceQueryRequest');
    assertSuccess('queryList', serviceName, response);
    return toServiceInfoJson(response.serviceInfo || {}, svc, grp);
  }

  /**
   * No-op in gRPC mode: heartbeats are managed by the persistent gRPC connection.
   */
  async sendBeat(_beatInfo: BeatInfo): Promise<number> {
    return 0;
  }

  async serverHealthy(): Promise<boolean> {
    try {
      const response = await this._transportClient.request({}, 'ServerCheckRequest');
      return !!(response && response.connectionId);
    } catch (_err) {
      return false;
    }
  }

  async getServiceList(
    pageNo: number,
    pageSize: number,
    groupName?: string,
  ): Promise<ServiceListResult> {
    const request = {
      namespace: this._namespace,
      groupName: groupName || '',
      pageNo,
      pageSize,
    };

    const response = await this._transportClient.request(request, 'ServiceListRequest');
    assertSuccess('getServiceList', groupName || '', response);
    return {
      count: Number(response.count || 0),
      data: response.serviceNames || [],
    };
  }

  async subscribe(serviceName: string, _groupName: string, _clusters: string): Promise<string> {
    const { serviceName: svc, groupName: grp } = splitGroupedName(serviceName);
    const info = await this.subscribeView(serviceName);
    return toServiceInfoJson(info || {}, svc, grp);
  }

  async unSubscribe(serviceName: string, _groupName: string, _clusters: string): Promise<void> {
    try {
      await this.unsubscribe(serviceName);
    } catch (err) {
      this._logger.warn('[GrpcNamingProxy] unSubscribe failed: %s', (err as Error).message);
    }
  }

  /**
   * Registers the push handler. The proxy generates the matching response with
   * the request ID; the callback only decides acceptance and cache updates.
   */
  registerPushHandler(handler: (view: any, epoch: number) => void): void {
    this._transportClient.registerServerPushHandler(
      'NotifySubscriberRequest',
      (request: any, epoch?: number) => {
        const pushEpoch = typeof epoch === 'number' ? epoch : this._transportClient.epoch;
        const decoded = this.decodePush(request);
        if (!decoded) {
          return this.errorResponse(request, 'NotifySubscriberRequest could not be decoded');
        }
        try {
          handler(decoded, pushEpoch);
        } catch (error) {
          this.emitBackgroundError(error);
        }
        return {
          __type: 'NotifySubscriberResponse',
          requestId: request && request.requestId,
          resultCode: 200,
          message: 'success',
        };
      },
    );
  }

  private decodePush(request: any): any | null {
    const si = request && request.serviceInfo;
    if (!si || typeof si !== 'object' || Array.isArray(si)) {
      this.emitBackgroundError(
        new NacosValidationError('NotifySubscriberRequest has no serviceInfo'),
      );
      return null;
    }
    const serviceName =
      typeof si.name === 'string' && si.name
        ? si.name
        : typeof request.serviceName === 'string'
          ? request.serviceName
          : '';
    if (!serviceName) {
      this.emitBackgroundError(
        new NacosValidationError('NotifySubscriberRequest has no service name'),
      );
      return null;
    }
    const groupName = si.groupName || request.groupName || DEFAULT_GROUP;
    return {
      ...si,
      name: serviceName.includes(SERVICE_INFO_SPLITER)
        ? serviceName
        : getGroupedName(serviceName, groupName),
      groupName,
      clusters: si.clusters || '',
    };
  }

  private errorResponse(request: any, message: string): any {
    return {
      __type: 'ErrorResponse',
      requestId: request && request.requestId,
      resultCode: 500,
      errorCode: 500,
      message,
    };
  }

  private emitBackgroundError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this._logger.warn('[GrpcNamingProxy] background error: %s', message);
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
  }

  async close(): Promise<void> {
    this._transportClient.removeServerPushHandler('NotifySubscriberRequest');
  }
}
