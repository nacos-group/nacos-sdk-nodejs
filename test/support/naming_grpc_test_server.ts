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

import { Host } from '../../packages/client/src/naming/interface';
import { Payload } from '../../packages/client/src/remote/payload_codec';
import {
  ControlledGrpcConnection,
  DecodedGrpcRequest,
  rawPayload,
} from './controlled_grpc_network';

export interface RecordedGrpcRequest extends DecodedGrpcRequest {
  connection: number;
}

export class NamingGrpcTestServer {
  services = new Map<string, Host[]>();
  requests: RecordedGrpcRequest[] = [];
  onRequest?: (
    request: DecodedGrpcRequest,
    connection: ControlledGrpcConnection,
  ) => Payload | Promise<Payload> | undefined;

  private key(serviceName: string, groupName: string): string {
    return `${groupName || 'DEFAULT_GROUP'}@@${serviceName}`;
  }

  set(serviceName: string, groupName: string, hosts: Host[]): void {
    this.services.set(this.key(serviceName, groupName), hosts);
  }

  hostsFor(serviceName: string, groupName: string): Host[] {
    return this.services.get(this.key(serviceName, groupName)) || [];
  }

  viewPayload(
    requestId: string,
    serviceName: string,
    groupName: string,
    hosts: Host[],
    overrides: Record<string, any> = {},
  ): Payload {
    const serviceInfo: any = {
      name: serviceName,
      groupName,
      clusters: '',
      cacheMillis: 60000,
      hosts,
      lastRefTime: 1,
      ...overrides,
    };
    if (overrides.removeHosts) {
      delete serviceInfo.hosts;
      delete serviceInfo.removeHosts;
    }
    return rawPayload('SubscribeServiceResponse', {
      requestId,
      resultCode: 200,
      serviceInfo,
    });
  }

  respond(
    request: DecodedGrpcRequest,
    connection: ControlledGrpcConnection,
  ): Payload | Promise<Payload> {
    this.requests.push({ ...request, connection: connection.index });
    const override = this.onRequest?.(request, connection);
    if (override !== undefined) return override;

    const body = request.body;
    switch (request.type) {
      case 'InstanceRequest': {
        if (body.type === 'registerInstance') {
          this.set(body.serviceName, body.groupName, [body.instance]);
        } else {
          this.set(body.serviceName, body.groupName, []);
        }
        return rawPayload('InstanceResponse', { requestId: body.requestId, resultCode: 200 });
      }
      case 'BatchInstanceRequest': {
        const instances = Array.isArray(body.instances) ? body.instances : [];
        this.set(body.serviceName, body.groupName, instances);
        return rawPayload('BatchInstanceResponse', { requestId: body.requestId, resultCode: 200 });
      }
      case 'SubscribeServiceRequest': {
        if (body.subscribe === false) {
          return rawPayload('SubscribeServiceResponse', {
            requestId: body.requestId,
            resultCode: 200,
          });
        }
        const groupName = body.groupName || 'DEFAULT_GROUP';
        return this.viewPayload(
          body.requestId,
          body.serviceName,
          groupName,
          this.hostsFor(body.serviceName, groupName),
        );
      }
      case 'ServiceQueryRequest': {
        const groupName = body.groupName || 'DEFAULT_GROUP';
        const hosts = this.hostsFor(body.serviceName, groupName);
        return rawPayload('QueryServiceResponse', {
          requestId: body.requestId,
          resultCode: 200,
          serviceInfo: {
            name: body.serviceName,
            groupName,
            clusters: '',
            cacheMillis: 60000,
            hosts,
            lastRefTime: 1,
          },
        });
      }
      case 'ServiceListRequest':
        return rawPayload('ServiceListResponse', {
          requestId: body.requestId,
          resultCode: 200,
          count: 0,
          serviceNames: [],
        });
      default:
        return rawPayload('InstanceResponse', { requestId: body.requestId, resultCode: 200 });
    }
  }

  subscribeRequests(connection?: number): RecordedGrpcRequest[] {
    return this.requests.filter(
      (request) =>
        request.type === 'SubscribeServiceRequest' &&
        (connection === undefined || request.connection === connection),
    );
  }
}
