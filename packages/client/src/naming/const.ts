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

export const VERSION = 'Nacos-Java-Client:v1.0.0';

export const ENCODING = 'UTF-8';

export const ENV_LIST_KEY = 'envList';

export const ALL_IPS = '000--00-ALL_IPS--00--000';

export const FAILOVER_SWITCH = '00-00---000-VIPSRV_FAILOVER_SWITCH-000---00-00';

export const NACOS_URL_BASE = '/nacos/v1/ns';

export const NACOS_URL_INSTANCE = NACOS_URL_BASE + '/instance';

export const DEFAULT_NAMESPACE_ID = 'default';

export const REQUEST_DOMAIN_RETRY_COUNT = 3;

export const DEFAULT_NAMING_ID = 'default';

export const NACOS_NAMING_LOG_NAME = 'com.alibaba.nacos.naming.log.filename';

export const NACOS_NAMING_LOG_LEVEL = 'com.alibaba.nacos.naming.log.level';

export const SERVER_ADDR_IP_SPLITER = ':';

export const NAMING_INSTANCE_ID_SPLITTER = '#';

export const NAMING_DEFAULT_CLUSTER_NAME = 'DEFAULT';

export const SERVICE_INFO_SPLITER = '@@';

export const DEFAULT_GROUP = 'DEFAULT_GROUP';

export const DEFAULT_DELAY = 5000;

/** Redo reconcile interval, matching Java `NamingGrpcRedoService`. */
export const REDO_INTERVAL_MS = 3000;

/** Server ability that selects the persistent gRPC route. */
export const SERVER_PERSISTENT_INSTANCE_BY_GRPC = 'supportPersistentInstanceByGrpc';

/**
 * The server `BatchInstanceRequestHandler` accepts only this type, for both batch
 * registration and batch deregistration.
 */
export const BATCH_REGISTER_INSTANCE = 'batchRegisterInstance';
