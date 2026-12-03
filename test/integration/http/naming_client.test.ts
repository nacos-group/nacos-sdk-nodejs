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
import { randomUUID } from 'crypto';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';

const logger = console;

const runId = randomUUID();

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeout = 15000,
  interval = 200,
  diagnostic: () => string = () => 'HTTP naming state did not converge',
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`${diagnostic()}; condition not met within ${timeout}ms`);
}

function identities(hosts: any[]): string[] {
  return hosts.map((host) => `${host.ip}:${host.port}`).sort();
}

// The 2.x HTTP cache keeps the last non-empty host list (empty responses never
// overwrite it), so deregistration is asserted through the client's own server
// query rather than the cache view.
async function getHostsFromServer(
  namingClient: NacosNamingClient,
  service: string,
  clusters: string,
): Promise<any[]> {
  const json = await (namingClient as any)._serverProxy.queryList(service, clusters, 0, false);
  return JSON.parse(json).hosts;
}

describe('HTTP-01: naming client regression', () => {
  let client: NacosNamingClient;
  const resources = new Map<string, { service: string; instance: any }>();

  async function register(service: string, instance: any): Promise<void> {
    resources.set(`${service}/${instance.ip}:${instance.port}`, { service, instance });
    await client.registerInstance(service, instance);
  }
  before(async function () {
    client = new NacosNamingClient({
      logger,
      serverList: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
      transport: 'http',
    });
    await client.ready();
  });
  afterEach(mm.restore);
  after(async () => {
    try {
      const results = await Promise.allSettled(
        [...resources.values()].map((resource) =>
          client.deregisterInstance(resource.service, resource.instance),
        ),
      );
      const failures = results.filter((result) => result.status === 'rejected');
      assert.strictEqual(
        failures.length,
        0,
        `naming cleanup failed: ${failures.map((result) => String(result.reason)).join('; ')}`,
      );
    } finally {
      await client?.close();
    }
  });

  it('HTTP-01: registers and deregisters instances in a custom cluster', async function () {
    const serviceName = `nodejs.test.custom-cluster.${runId}`;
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

    await register(serviceName, instance_1);
    await register(serviceName, instance_2);

    await waitUntil(
      async () => (await client.getAllInstances(serviceName, undefined, 'NODEJS')).length === 2,
    );
    const hosts = await client.getAllInstances(serviceName, undefined, 'NODEJS');
    assert(hosts.find((host: any) => host.ip === '1.1.1.1' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    await client.deregisterInstance(serviceName, instance_1);
    await waitUntil(
      async () => (await client.getAllInstances(serviceName, undefined, 'NODEJS')).length === 1,
    );
    assert(
      (await client.getAllInstances(serviceName, undefined, 'NODEJS')).find(
        (host: any) => host.ip === '2.2.2.2' && host.port === 8080,
      ),
    );

    await client.deregisterInstance(serviceName, instance_2);
    await waitUntil(
      async () => (await getHostsFromServer(client, serviceName, 'NODEJS')).length === 0,
    );
  });

  it('HTTP-01: registers and deregisters instances in the default cluster', async function () {
    const serviceName = `nodejs.test.default-cluster.${runId}`;
    const instance_1 = {
      ip: '1.1.1.1',
      port: 8080,
    };
    const instance_2 = {
      ip: '2.2.2.2',
      port: 8080,
    };

    await register(serviceName, instance_1);
    await register(serviceName, instance_2);

    await waitUntil(async () => (await client.getAllInstances(serviceName)).length === 2);
    const hosts = await client.getAllInstances(serviceName);
    assert(hosts.find((host: any) => host.ip === '1.1.1.1' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '2.2.2.2' && host.port === 8080));

    await client.deregisterInstance(serviceName, instance_1);
    await waitUntil(async () => (await client.getAllInstances(serviceName)).length === 1);
    assert(
      (await client.getAllInstances(serviceName)).find(
        (host: any) => host.ip === '2.2.2.2' && host.port === 8080,
      ),
    );

    await client.deregisterInstance(serviceName, instance_2);
    await waitUntil(async () => (await getHostsFromServer(client, serviceName, '')).length === 0);
  });

  it('HTTP-01: a cold subscription delivers later nonempty two-to-one changes', async function () {
    this.timeout(60000);
    const service = `nodejs.test.ongoing-subscription.${runId}`;
    const info = { serviceName: service, clusters: 'NODEJS' };
    const first = { ip: '10.11.12.1', port: 8080, clusterName: 'NODEJS' };
    const second = { ip: '10.11.12.2', port: 8080, clusterName: 'NODEJS' };
    const deliveries: string[][] = [];
    const listener = (hosts: any[]) => {
      deliveries.push(identities(hosts));
    };
    const latest = () => deliveries[deliveries.length - 1] || [];
    const waitForPayload = async (expected: string[]) => {
      await waitUntil(
        () => JSON.stringify(latest()) === JSON.stringify(expected),
        15000,
        200,
        () =>
          `HTTP naming callback for ${service} expected ${JSON.stringify(expected)}, ` +
          `received ${JSON.stringify(deliveries)}`,
      );
      assert.deepStrictEqual(
        latest(),
        expected,
        'HTTP naming callback must deliver the expected instances',
      );
    };

    try {
      // Subscribe before registration and without any getAllInstances call: a
      // cache poll must never stand in for a later application callback.
      client.subscribe(info, listener);
      await register(service, first);
      await register(service, second);
      await waitForPayload(['10.11.12.1:8080', '10.11.12.2:8080']);
      const twoIndex = deliveries.length - 1;

      await client.deregisterInstance(service, first);
      await waitForPayload(['10.11.12.2:8080']);
      assert(deliveries.length - 1 > twoIndex, 'one-host payload must be a later callback');

      await client.deregisterInstance(service, second);
      await waitUntil(
        async () => (await getHostsFromServer(client, service, 'NODEJS')).length === 0,
        15000,
        200,
        () => `${service} must be empty on the server after last deregistration`,
      );
      // Deliberately do not require an empty callback: HTTP retains its last nonempty view.
    } finally {
      try {
        client.unSubscribe(info, listener);
      } finally {
        const results = await Promise.allSettled([
          client.deregisterInstance(service, first),
          client.deregisterInstance(service, second),
        ]);
        const failures = results.filter((result) => result.status === 'rejected');
        assert.strictEqual(
          failures.length,
          0,
          `subscription cleanup failed for ${service}: ${failures.map((result) => String(result.reason)).join('; ')}`,
        );
      }
    }
  });

  it('HTTP-01: supports registerInstance(serviceName, instance)', async function () {
    const metadataService = `nodejs.test.xxx.${runId}`;
    await register(metadataService, {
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
    try {
      client.subscribe(metadataService, (val: any[]) => {
        hosts = val;
      });
      await waitUntil(() => hosts.length === 1);
      assert(hosts[0].ip === '1.1.1.1');
    } finally {
      client.unSubscribe(metadataService);
    }
  });

  it('HTTP-01: gets all instances', async function () {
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
    await register(allService, instance_1);
    await register(allService, instance_2);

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

  it('HTTP-01: selects healthy instances', async function () {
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
    await register(selectService, instance_1);
    await register(selectService, instance_2);
    await register(selectService, instance_3);

    await waitUntil(async () => (await client.selectInstances(selectService)).length === 2);
    let hosts: any[] = await client.selectInstances(selectService);
    assert(hosts.find((host: any) => host.ip === '11.11.11.11' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '33.33.33.33' && host.port === 8080));

    hosts = await client.selectInstances(selectService, 'DEFAULT_GROUP', 'NODEJS,OTHERS');
    assert(hosts.length === 2);
    assert(hosts.find((host: any) => host.ip === '11.11.11.11' && host.port === 8080));
    assert(hosts.find((host: any) => host.ip === '33.33.33.33' && host.port === 8080));

    hosts = await client.selectInstances(
      selectService,
      'DEFAULT_GROUP',
      'NODEJS,OTHERS',
      false,
      false,
    );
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

  it('HTTP-01: gets server status', async function () {
    let status = await client.getServerStatus();
    assert(status === 'UP');
    mm((client as any)._serverProxy, 'serverHealthy', () => false);
    status = await client.getServerStatus();
    assert(status === 'DOWN');
  });
});
