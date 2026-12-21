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
const zlib = require('zlib');
const crypto = require('crypto');
import { SERVICE_INFO_SPLITER, DEFAULT_GROUP } from './const';
import { Host } from './interface';

const GZIP_MAGIC = 35615;

export function isGzipStream(buf: any): boolean {
  if (!buf || buf.length < 2) {
    return false;
  }
  return GZIP_MAGIC === (((buf[1] << 8) | buf[0]) & 0xffff);
}

export function tryDecompress(buf: any): any {
  if (!isGzipStream(buf)) {
    return buf;
  }
  return zlib.gunzipSync(buf);
}

export function sign(data: string, key: string): string {
  return crypto.createHmac('sha1', key).update(data).digest('base64');
}

export function getGroupedName(serviceName: string, groupName: string): string {
  return groupName + SERVICE_INFO_SPLITER + serviceName;
}

/**
 * Split a grouped name at the first separator. Naming always builds the grouped
 * name as `<group>@@<service>`, so the group is everything before it.
 */
export function splitGroupedName(nameWithGroup: string): {
  groupName: string;
  serviceName: string;
} {
  const index = nameWithGroup.indexOf(SERVICE_INFO_SPLITER);
  if (index < 0) {
    return { groupName: DEFAULT_GROUP, serviceName: nameWithGroup };
  }
  return {
    groupName: nameWithGroup.slice(0, index),
    serviceName: nameWithGroup.slice(index + SERVICE_INFO_SPLITER.length),
  };
}

export function getServiceName(serviceNameWithGroup: string): string {
  if (!serviceNameWithGroup.includes(SERVICE_INFO_SPLITER)) {
    return serviceNameWithGroup;
  }
  return serviceNameWithGroup.split(SERVICE_INFO_SPLITER)[1];
}

export function getGroupName(serviceNameWithGroup: string): string {
  if (!serviceNameWithGroup.includes(SERVICE_INFO_SPLITER)) {
    return DEFAULT_GROUP;
  }
  return serviceNameWithGroup.split(SERVICE_INFO_SPLITER)[0];
}

/**
 * Select one host from the list using weighted random selection,
 * aligned with the Java SDK `NamingUtils#selectOneWithWeight`.
 * Every host is expected to carry a positive weight; a host with a
 * larger weight is proportionally more likely to be picked.
 * Returns null when the list is empty.
 */
export function chooseHostByWeight(hosts: Host[]): Host | null {
  if (!hosts || hosts.length === 0) {
    return null;
  }
  if (hosts.length === 1) {
    return hosts[0];
  }
  let totalWeight = 0;
  for (const host of hosts) {
    totalWeight += host.weight;
  }
  const random = Math.random() * totalWeight;
  let currentWeight = 0;
  for (const host of hosts) {
    currentWeight += host.weight;
    if (random < currentWeight) {
      return host;
    }
  }
  return hosts[hosts.length - 1];
}
