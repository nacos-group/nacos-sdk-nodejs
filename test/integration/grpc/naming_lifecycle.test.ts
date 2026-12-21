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

// Real-server lifecycle coverage for #171: batch sets, persistent instances,
// missing-instance deregistration, and subscribe/unsubscribe delivery. Run with
// `test:integration:grpc` against Nacos 3.x. Reconnect/redo stays in the
// controlled unit suites because CI does not restart the server.

import * as assert from 'assert';
import * as crypto from 'crypto';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';

const logger = console;
const NACOS_HOST = process.env.NACOS_HOST || '127.0.0.1';
const NACOS_PORT = process.env.NACOS_PORT || '8848';
const NACOS_USERNAME = process.env.NACOS_USERNAME || 'nacos';
const NACOS_PASSWORD = process.env.NACOS_PASSWORD || 'nacos';

function uniqueServiceName(prefix: string): string {
  return `nodejs.lifecycle.${prefix}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
}

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeout = 20000,
  interval = 200,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

function ips(hosts: any[]): string[] {
  return (hosts || []).map((host) => host.ip).sort();
}

/** Queries the server directly instead of trusting the local subscription cache. */
function directInstances(client: NacosNamingClient, serviceName: string): Promise<any[]> {
  return client.getAllInstances(serviceName, 'DEFAULT_GROUP', '', false);
}

function options(): any {
  return {
    logger,
    serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
    username: NACOS_USERNAME,
    password: NACOS_PASSWORD,
  };
}

async function clearBatch(client: NacosNamingClient, serviceName: string): Promise<void> {
  try {
    await client.batchRegisterInstance(serviceName, []);
  } catch (_error) {
    /* best effort cleanup */
  }
}

describe('test/integration/grpc/naming_lifecycle.test.ts', () => {
  let client: NacosNamingClient;

  before(async () => {
    client = new NacosNamingClient(options());
    await client.ready();
  });

  after(async () => {
    if (client) {
      await client.close();
    }
  });

  it('[NAM-10][NAM-11][NAM-13][NAM-14][MIG-07] replaces and removes batch sets while single registrations accumulate', async function () {
    this.timeout(90000);
    const serviceName = uniqueServiceName('batch');
    const first = { ip: '10.20.0.1', port: 8848 };
    const second = { ip: '10.20.0.2', port: 8848 };
    const third = { ip: '10.20.0.3', port: 8848 };
    try {
      await client.batchRegisterInstance(serviceName, [first, second]);
      await waitUntil(async () => ips(await directInstances(client, serviceName)).length === 2);

      // B1: an explicit empty batch clears the publication; it must not reach the
      // server as a null list (which NPEs) or leave the instances behind.
      await client.batchRegisterInstance(serviceName, []);
      await waitUntil(async () => ips(await directInstances(client, serviceName)).length === 0);

      await client.batchRegisterInstance(serviceName, [first, second]);
      await waitUntil(async () => ips(await directInstances(client, serviceName)).length === 2);
      await client.batchDeregisterInstance(serviceName, [first, second]);
      await waitUntil(async () => ips(await directInstances(client, serviceName)).length === 0);

      await client.batchRegisterInstance(serviceName, [third]);
      await waitUntil(async () => {
        const current = ips(await directInstances(client, serviceName));
        return current.length === 1 && current[0] === third.ip;
      });

      await client.batchDeregisterInstance(serviceName, [third]);
      await waitUntil(async () => ips(await directInstances(client, serviceName)).length === 0);
    } finally {
      await clearBatch(client, serviceName);
    }

    const singleService = uniqueServiceName('single');
    const fourth = { ip: '10.20.0.4', port: 8848 };
    const fifth = { ip: '10.20.0.5', port: 8848 };
    try {
      // Two single registrations keep both instances (MIG-07).
      await client.registerInstance(singleService, fourth);
      await client.registerInstance(singleService, fifth);
      await waitUntil(async () => ips(await directInstances(client, singleService)).length === 2);

      await client.deregisterInstance(singleService, fourth);
      await waitUntil(async () => {
        const current = ips(await directInstances(client, singleService));
        return current.length === 1 && current[0] === fifth.ip;
      });
    } finally {
      await client.deregisterInstance(singleService, fifth).catch(() => {});
    }
  });

  it('[NAM-16][NAM-23] keeps a persistent instance after close and deregisters it', async function () {
    this.timeout(90000);
    const serviceName = uniqueServiceName('persistent');
    const persistent = { ip: '10.20.1.9', port: 8848, ephemeral: false };
    const owner = new NacosNamingClient(options());
    let ownerClosed = false;
    try {
      await owner.ready();
      await owner.registerInstance(serviceName, persistent);
      await waitUntil(async () =>
        ips(await directInstances(client, serviceName)).includes(persistent.ip),
      );

      const host = (await directInstances(client, serviceName)).find(
        (item) => item.ip === persistent.ip,
      ) as any;
      assert(host, 'the persistent instance should be discoverable');
      assert.strictEqual(host.ephemeral, false, 'the server should report ephemeral=false');

      await owner.close();
      ownerClosed = true;
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert(
        ips(await directInstances(client, serviceName)).includes(persistent.ip),
        'a persistent instance survives the registering client close',
      );
    } finally {
      if (!ownerClosed) {
        await owner.close().catch(() => {});
      }
      await client.deregisterInstance(serviceName, persistent).catch(() => {});
    }
  });

  it('[NAM-20][NAM-22] deregisters a missing instance and removes an ephemeral one', async function () {
    this.timeout(90000);
    const serviceName = uniqueServiceName('remove');
    const ephemeral = { ip: '10.20.2.1', port: 8848 };
    try {
      await client.deregisterInstance(serviceName, { ip: '10.20.2.254', port: 8848 });

      await client.registerInstance(serviceName, ephemeral);
      await waitUntil(async () =>
        ips(await directInstances(client, serviceName)).includes(ephemeral.ip),
      );
      await client.deregisterInstance(serviceName, ephemeral);
      await waitUntil(
        async () => !ips(await directInstances(client, serviceName)).includes(ephemeral.ip),
      );
    } finally {
      await client.deregisterInstance(serviceName, ephemeral).catch(() => {});
    }
  });

  it('[NAM-66] delivers a real subscription and stops after unsubscribe', async function () {
    this.timeout(90000);
    const serviceName = uniqueServiceName('subscribe');
    const instance = { ip: '10.20.3.1', port: 8848 };
    const listenerCalled: any[][] = [];
    const listener = (hosts: any[]): void => {
      listenerCalled.push(hosts);
    };
    try {
      client.subscribe(serviceName, listener);
      await client.getAllInstances(serviceName);
      assert(!listenerCalled.some((hosts) => ips(hosts).includes(instance.ip)));
      await client.registerInstance(serviceName, instance);
      await waitUntil(() => listenerCalled.some((hosts) => ips(hosts).includes(instance.ip)));

      client.unSubscribe(serviceName, listener);
      const callsAfterUnsubscribe = listenerCalled.length;
      await client.deregisterInstance(serviceName, instance);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.strictEqual(
        listenerCalled.length,
        callsAfterUnsubscribe,
        'a removed listener must not be called after unsubscribe',
      );
    } finally {
      client.unSubscribe(serviceName, listener);
      await client.deregisterInstance(serviceName, instance).catch(() => {});
    }
  });
});
