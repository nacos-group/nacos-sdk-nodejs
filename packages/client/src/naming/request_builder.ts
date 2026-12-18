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

import { Instance } from './instance';
import { BATCH_REGISTER_INSTANCE, NAMING_DEFAULT_CLUSTER_NAME } from './const';

/** The nested `Instance` message. The service name is always the plain name. */
export interface WireInstance {
  instanceId: string;
  ip: string;
  port: number;
  weight: number;
  healthy: boolean;
  enabled: boolean;
  ephemeral: boolean;
  clusterName: string;
  serviceName: string;
  metadata: Record<string, string>;
}

export interface WireInstanceRequest {
  namespace: string;
  serviceName: string;
  groupName: string;
  type: 'registerInstance' | 'deregisterInstance';
  instance: WireInstance;
}

export interface WireBatchInstanceRequest {
  namespace: string;
  serviceName: string;
  groupName: string;
  type: string;
  instances: WireInstance[];
}

export interface WireSubscribeServiceRequest {
  namespace: string;
  serviceName: string;
  groupName: string;
  clusters: string;
  subscribe: boolean;
}

export function toWireInstance(instance: Instance): WireInstance {
  return {
    instanceId: instance.instanceId || '',
    ip: instance.ip,
    port: instance.port,
    weight: instance.weight,
    healthy: instance.healthy !== false,
    enabled: instance.enabled !== false,
    ephemeral: instance.ephemeral !== false,
    clusterName: instance.clusterName || NAMING_DEFAULT_CLUSTER_NAME,
    // Responses carry the plain name and the group separately (G-07).
    serviceName: instance.serviceName || '',
    metadata: instance.metadata || {},
  };
}

export function buildInstanceRequest(
  type: 'registerInstance' | 'deregisterInstance',
  namespace: string,
  serviceName: string,
  groupName: string,
  instance: Instance,
): WireInstanceRequest {
  return {
    namespace,
    serviceName,
    groupName,
    type,
    instance: toWireInstance(instance),
  };
}

/**
 * A batch always carries the complete desired set. The server handler accepts
 * only `batchRegisterInstance`, for registration and deregistration alike.
 */
export function buildBatchRequest(
  namespace: string,
  serviceName: string,
  groupName: string,
  instances: Instance[],
): WireBatchInstanceRequest {
  return {
    namespace,
    serviceName,
    groupName,
    type: BATCH_REGISTER_INSTANCE,
    instances: instances.map((instance) => toWireInstance(instance)),
  };
}

export function buildPersistentRequest(
  type: 'registerInstance' | 'deregisterInstance',
  namespace: string,
  serviceName: string,
  groupName: string,
  instance: Instance,
): WireInstanceRequest {
  const wire = toWireInstance(instance);
  wire.ephemeral = false;
  return {
    namespace,
    serviceName,
    groupName,
    type,
    instance: wire,
  };
}

/** The server subscription always covers all clusters (container cluster = NULL). */
export function buildSubscribeRequest(
  type: 'subscribe' | 'unsubscribe',
  namespace: string,
  serviceName: string,
  groupName: string,
): WireSubscribeServiceRequest {
  return {
    namespace,
    serviceName,
    groupName,
    clusters: '',
    subscribe: type === 'subscribe',
  };
}
