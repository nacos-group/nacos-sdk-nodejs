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

import { ClientWorker } from '../../../packages/client/src/config/client_worker';
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { HttpAgent } from '../../../packages/client/src/config/http_agent';
import { createDefaultConfiguration } from '../../support/config';
import * as mm from 'mm';
import * as assert from 'assert';

const pedding = require('pedding');
const { rimraf } = require('mz-modules');
const runId = randomUUID();
const cacheDir = path.join(__dirname, `.cache-${runId}`);

function getClient(configuration: ReturnType<typeof createDefaultConfiguration>): ClientWorker {
  return new ClientWorker({ configuration });
}

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  diagnostic: string | (() => string),
  timeout = 15000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const message = typeof diagnostic === 'function' ? diagnostic() : diagnostic;
  throw new Error(`${message}; condition not met within ${timeout}ms`);
}

describe('HTTP-02: legacy ClientWorker direct mode', () => {
  const configuration = createDefaultConfiguration({
    serverAddr: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
    namespace: '',
    cacheDir,
  });
  const snapshot = new Snapshot({ configuration });
  const serverMgr = new ServerListManager({ configuration });
  const httpAgent = new HttpAgent({ configuration });
  configuration.merge({ snapshot, serverMgr, httpAgent });

  const dataId = `http-worker-${runId}`;
  const group = 'DEFAULT_GROUP';
  const resources = new Map<string, { dataId: string; group: string }>();
  let client: ClientWorker;

  async function publish(worker: ClientWorker, id: string, configGroup: string, content: string) {
    // Record before publishing, so an ambiguous failed write still gets cleanup.
    resources.set(`${configGroup}/${id}`, { dataId: id, group: configGroup });
    return worker.publishSingle(id, configGroup, content);
  }

  before(async () => {
    client = getClient(configuration);
    await publish(client, dataId, group, '10.123.32.1:8080');
    await client.ready();
    await waitUntil(
      async () => (await client.getConfig(dataId, group)) === '10.123.32.1:8080',
      `initial config ${dataId}/${group} must be readable`,
    );
  });
  afterEach(mm.restore);

  after(async () => {
    try {
      const results = await Promise.allSettled(
        [...resources.values()].map((info) => client.remove(info.dataId, info.group)),
      );
      const failures = results.filter((result) => result.status === 'rejected');
      assert.strictEqual(
        failures.length,
        0,
        `config cleanup failed: ${failures.map((result) => String(result.reason)).join('; ')}`,
      );
    } finally {
      // Cleanup failure must never prevent closing the global client and manager.
      client?.close();
      serverMgr.close();
      await rimraf(cacheDir);
    }
  });

  it('HTTP-02: subscribes multiple times with the current value', async () => {
    const info = { dataId, group };
    const values: (string | null)[] = [];
    try {
      client.subscribe(info, (value: string | null) => values.push(value));
      await waitUntil(() => values.length === 1, `first listener for ${dataId} must be called`);
      client.subscribe(info, (value: string | null) => values.push(value));
      await waitUntil(() => values.length === 2, `second listener for ${dataId} must be called`);
      assert.deepStrictEqual(values, ['10.123.32.1:8080', '10.123.32.1:8080']);
    } finally {
      client.unSubscribe(info);
    }
  });

  it('HTTP-02: gets config from the Nacos server', async () => {
    assert.strictEqual(await client.getConfig(dataId, group), '10.123.32.1:8080');
  });

  it('HTTP-02: does not emit duplicate values during another completed sync', async () => {
    const localClient = getClient(configuration);
    const infos = ['routerule', 'forbiddenuserrule', 'apprule', 'tangram'].map((name) => ({
      dataId: `missing-${name}-${runId}`,
      group,
    }));
    const counts = infos.map(() => 0);
    const values: (string | null)[] = [];
    try {
      await localClient.ready();
      infos.forEach((info, index) =>
        localClient.subscribe(info, (value: string | null) => {
          values.push(value);
          counts[index]++;
        }),
      );
      await waitUntil(
        () => counts.every((count) => count === 1),
        () => `all four missing config listeners must receive their first value; counts=${counts}`,
      );
      assert.deepStrictEqual(values, [null, null, null, null]);
      // Observe a completed real sync rather than assuming a fixed sleep covered one.
      await (localClient as any).syncConfigs(infos);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepStrictEqual(counts, [1, 1, 1, 1]);
    } finally {
      localClient.close();
    }
  });

  it('HTTP-02: ready callbacks remain repeatable', (done) => {
    done = pedding(3, done);
    client.ready(done);
    client.ready(done);
    client.ready(() => {
      client.ready(done);
    });
  });

  it('HTTP-02: subscribes a missing config', async () => {
    const info = { dataId: `not-exists-${runId}`, group };
    const values: (string | null)[] = [];
    try {
      client.subscribe(info, (value: string | null) => values.push(value));
      await waitUntil(() => values.length > 0, `missing config ${info.dataId} must notify`);
      assert.deepStrictEqual(values, [null]);
    } finally {
      client.unSubscribe(info);
    }
  });

  it('HTTP-02: gets config before explicitly awaiting ready', async () => {
    const localClient = getClient(configuration);
    const id = `before-ready-${runId}`;
    const configGroup = 'testGroup';
    try {
      await publish(localClient, id, configGroup, '10.123.32.1:8080');
      await waitUntil(
        async () => (await localClient.getConfig(id, configGroup)) === '10.123.32.1:8080',
        `${id}/${configGroup} must be readable before explicitly awaiting ready`,
      );
      assert.strictEqual(await localClient.getConfig(id, configGroup), '10.123.32.1:8080');
    } finally {
      try {
        await localClient.remove(id, configGroup);
      } finally {
        localClient.close();
      }
    }
  });

  it('HTTP-02: publishes and reads content', async () => {
    for (const [suffix, content] of [
      ['plain', 'test-content'],
      ['unicode', 'tj'],
    ]) {
      const id = `${suffix}-${runId}`;
      assert.strictEqual(await publish(client, id, 'test-group', content), true);
      await waitUntil(
        async () => (await client.getConfig(id, 'test-group')) === content,
        `published config ${id} must become readable`,
      );
    }
  });

  it('HTTP-02: delivers updated Unicode content', async function () {
    this.timeout(90000);
    const localClient = getClient(configuration);
    const id = `encoding-${runId}`;
    const info = { dataId: id, group: 'test-group' };
    const values: (string | null)[] = [];
    try {
      await localClient.ready();
      assert.strictEqual(await publish(localClient, id, info.group, '你好'), true);
      await waitUntil(
        async () => (await localClient.getConfig(id, info.group)) === '你好',
        `${id} must be readable before subscription`,
      );
      localClient.subscribe(info, (value: string | null) => values.push(value));
      await waitUntil(() => values.includes('你好'), `${id} must deliver initial Unicode content`);
      assert.strictEqual(await publish(localClient, id, info.group, '你好啊'), true);
      await waitUntil(
        () => values.includes('你好啊'),
        `${id} must deliver updated Unicode content`,
      );
      assert.deepStrictEqual(values, ['你好', '你好啊']);
    } finally {
      localClient.close();
    }
  });

  it('HTTP-02: removes config from the Nacos server', async () => {
    const id = `remove-${runId}`;
    assert.strictEqual(await publish(client, id, 'test-group', 'test-content'), true);
    await waitUntil(
      async () => (await client.getConfig(id, 'test-group')) === 'test-content',
      `${id} must be readable before removal`,
    );
    assert.strictEqual(await client.remove(id, 'test-group'), true);
    await waitUntil(
      async () => (await client.getConfig(id, 'test-group')) === null,
      `${id} must be absent after removal`,
    );
  });
});
