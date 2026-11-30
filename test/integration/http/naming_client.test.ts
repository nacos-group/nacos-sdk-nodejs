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

import * as assert from 'assert';
import * as mm from 'mm';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';

const logger = console;

const runId = `${process.versions.node}.${Date.now()}`;
const serviceName = `nodejs.test.${runId}`;

async function waitUntil(check: () => Promise<boolean> | boolean, timeout = 15000, interval = 200): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

// The 2.x HTTP cache keeps the last non-empty host list (empty responses never
// overwrite it), so deregistration is asserted through the client's own server
// query rather than the cache view.
async function getHostsFromServer(namingClient: NacosNamingClient, service: string, clusters: string): Promise<any[]> {
  const json = await (namingClient as any)._serverProxy.queryList(service, clusters, 0, false);
  return JSON.parse(json).hosts;
}

describe('test/naming/client.test.js', () => {
  let client: NacosNamingClient;
  before(async function() {
    client = new NacosNamingClient({
      logger,
      serverList: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
      transport: 'http',
    });
    await client.ready();
  });
  afterEach(mm.restore);
  after(async () => {
    await client.close();
  });

  it('should registerInstance & deregisterInstance ok', async function() {
    const instance_1 = {
      ip: '1.1.1.1',
      port: 8080,
      clusterName: 'NODEJS',
    };
    const instance_2 = {
      ip: '2.2.2.2',
      port: 8080,
      clusterName: 'NODEJS',
    };

    await client.registerInstance(serviceName, instance_1);
    await client.registerInstance(serviceName, instance_2);

    await waitUntil(async () => (await client.getAllInstances(serviceName, undefined, 'NODEJS')).length === 2);
    const hosts = await client.getAllInstances(serviceName, undefined, 'NODEJS');
    assert(hosts.find((host: any) => host.ip === '1.1.1.1' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    await client.deregisterInstance(serviceName, instance_1);
    await waitUntil(async () => (await client.getAllInstances(serviceName, undefined, 'NODEJS')).length === 1);
    assert((await client.getAllInstances(serviceName, undefined, 'NODEJS'))
      .find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    await client.deregisterInstance(serviceName, instance_2);
    await waitUntil(async () => (await getHostsFromServer(client, serviceName, 'NODEJS')).length === 0);
  });

  it('should registerInstance & deregisterInstance with default cluster ok', async function() {
    const instance_1 = {
      ip: '1.1.1.1',
      port: 8080,
    };
    const instance_2 = {
      ip: '2.2.2.2',
      port: 8080,
    };

    await client.registerInstance(serviceName, instance_1);
    await client.registerInstance(serviceName, instance_2);

    await waitUntil(async () => (await client.getAllInstances(serviceName)).length === 2);
    const hosts = await client.getAllInstances(serviceName);
    assert(hosts.find((host: any) => host.ip === '1.1.1.1' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    await client.deregisterInstance(serviceName, instance_1);
    await waitUntil(async () => (await client.getAllInstances(serviceName)).length === 1);
    assert((await client.getAllInstances(serviceName))
      .find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    await client.deregisterInstance(serviceName, instance_2);
    await waitUntil(async () => (await getHostsFromServer(client, serviceName, '')).length === 0);
  });

  it('should support registerInstance(serviceName, instance)', async function() {
    const metadataService = `nodejs.test.xxx.${runId}`;
    await client.registerInstance(metadataService, {
      ip: '1.1.1.1',
      port: 8888,
      metadata: {
        xxx: 'yyy',
        foo: 'bar',
      },
    });

    await waitUntil(async () => (await client.getAllInstances(metadataService)).length === 1);
    let hosts: any[] = await client.getAllInstances(metadataService);
    const host = hosts.find((host: any) => {
      return host.ip === '1.1.1.1' && host.port === 8888;
    });
    assert.deepEqual(host.metadata, { foo: 'bar', xxx: 'yyy' });

    hosts = [];
    client.subscribe(metadataService, (val: any[]) => {
      hosts = val;
    });
    await waitUntil(() => hosts.length === 1);
    assert(hosts[0].ip === '1.1.1.1');
    client.unSubscribe(metadataService);
  });

  it('should getAllInstances ok', async function() {
    const allService = `nodejs.test.getAllInstances.${runId}`;
    const instance_1 = {
      ip: '1.1.1.1',
      port: 8080,
      clusterName: 'NODEJS',
    };
    const instance_2 = {
      ip: '2.2.2.2',
      port: 8080,
      clusterName: 'OTHERS',
    };
    await client.registerInstance(allService, instance_1);
    await client.registerInstance(allService, instance_2);

    await waitUntil(async () => (await client.getAllInstances(allService)).length === 2);
    let hosts: any[] = await client.getAllInstances(allService);
    assert(hosts.find((host: any) => host.ip === '1.1.1.1' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    hosts = await client.getAllInstances(allService, 'DEFAULT_GROUP', 'NODEJS,OTHERS');
    assert(hosts.length === 2);

    hosts = await client.getAllInstances(allService, 'DEFAULT_GROUP', 'NODEJS,OTHERS', false);
    assert(hosts.length === 2);

    hosts = await client.getAllInstances(allService, 'DEFAULT_GROUP', 'NODEJS');
    assert(hosts.length === 1);
    assert(hosts.find((host: any) => host.ip === '1.1.1.1' && host.port === 8080));

    await client.deregisterInstance(allService, instance_1);
    await client.deregisterInstance(allService, instance_2);

    await waitUntil(async () => (await getHostsFromServer(client, allService, '')).length === 0);
  });

  it('should selectInstances ok', async function() {
    const selectService = `nodejs.test.selectInstance.${runId}`;
    const instance_1 = {
      ip: '11.11.11.11',
      port: 8080,
      healthy: true,
      clusterName: 'NODEJS',
      ephemeral: false,
    };
    const instance_2 = {
      ip: '22.22.22.22',
      port: 8080,
      healthy: false,
      clusterName: 'OTHERS',
      ephemeral: false,
    };
    const instance_3 = {
      ip: '33.33.33.33',
      port: 8080,
      healthy: true,
      clusterName: 'OTHERS',
      ephemeral: false,
    };
    await client.registerInstance(selectService, instance_1);
    await client.registerInstance(selectService, instance_2);
    await client.registerInstance(selectService, instance_3);

    await waitUntil(async () => (await client.selectInstances(selectService)).length === 2);
    let hosts: any[] = await client.selectInstances(selectService);
    assert(hosts.find((host: any) => host.ip === '11.11.11.11' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '33.33.33.33' && host.port === 8080));

    hosts = await client.selectInstances(selectService, 'DEFAULT_GROUP', 'NODEJS,OTHERS');
    assert(hosts.length === 2);
    assert(hosts.find((host: any) => host.ip === '11.11.11.11' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '33.33.33.33' && host.port === 8080));

    hosts = await client.selectInstances(selectService, 'DEFAULT_GROUP', 'NODEJS,OTHERS', false, false);
    assert(hosts.length === 1);
    assert(hosts.find((host: any) => host.ip === '22.22.22.22' && host.port === 8080));

    hosts = await client.selectInstances(selectService, 'DEFAULT_GROUP', 'OTHERS');
    assert(hosts.length === 1);
    assert(hosts.find((host: any) => host.ip === '33.33.33.33' && host.port === 8080));

    hosts = await client.selectInstances(selectService, 'DEFAULT_GROUP', 'OTHERS', false);
    assert(hosts.length === 1);
    assert(hosts.find((host: any) => host.ip === '22.22.22.22' && host.port === 8080));

    await client.deregisterInstance(selectService, instance_1);
    await client.deregisterInstance(selectService, instance_2);
    await client.deregisterInstance(selectService, instance_3);

    await waitUntil(async () => (await getHostsFromServer(client, selectService, '')).length === 0);
  });

  it('should getServerStatus ok', async function() {
    let status = await client.getServerStatus();
    assert(status === 'UP');
    mm((client as any)._serverProxy, 'serverHealthy', () => false);
    status = await client.getServerStatus();
    assert(status === 'DOWN');
  });
});