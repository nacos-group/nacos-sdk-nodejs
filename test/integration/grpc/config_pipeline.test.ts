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
import * as crypto from 'crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NacosConfigClient, NacosServerError } from '../../../packages/client/src';
import type { ClientOptions } from '../../../packages/client/src';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const NACOS_HOST = process.env.NACOS_HOST || '127.0.0.1';
const NACOS_PORT = process.env.NACOS_PORT || '8848';
const NACOS_USERNAME = process.env.NACOS_USERNAME || 'nacos';
const NACOS_PASSWORD = process.env.NACOS_PASSWORD || 'nacos';
const GROUP = 'DEFAULT_GROUP';

function uniqueDataId(prefix: string): string {
  return `nodejs.pipeline.${prefix}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
}

function md5(content: string): string {
  return crypto.createHash('md5').update(content).digest('hex');
}

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeout = 15000,
  interval = 100,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      // Transient transport/read errors are retried until the deadline.
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const detail = lastError instanceof Error ? `; last error: ${lastError.message}` : '';
  throw new Error(`timed out after ${timeout}ms waiting for ${description}${detail}`);
}

async function waitUntilValue(
  read: () => Promise<string | null>,
  expected: string | null,
  description: string,
  timeout = 15000,
): Promise<void> {
  await waitUntil(async () => (await read()) === expected, description, timeout);
}

function createClient(options: Partial<ClientOptions> = {}): NacosConfigClient {
  const client = new NacosConfigClient({
    serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
    namespace: 'public',
    username: NACOS_USERNAME,
    password: NACOS_PASSWORD,
    logger,
    ...options,
  });
  client.on('error', () => {
    /* unexpected background errors surface through the awaited operations */
  });
  return client;
}

async function closeAll(clients: NacosConfigClient[]): Promise<void> {
  for (const client of clients) {
    try {
      await client.close();
    } catch (_error) {
      // best-effort cleanup
    }
  }
}

describe('test/integration/grpc/config_pipeline.test.ts', () => {
  it('[CFG-68] applies onPublish filters to publish, CAS and fresh-client reads', async function () {
    this.timeout(90000);
    const dataId = uniqueDataId('filter');
    const filtered = createClient();
    filtered.addConfigFilter({
      name: 'stub',
      order: 0,
      async onPublish(ctx) {
        ctx.content = `${ctx.content}|suffix`;
        ctx.encryptedDataKey = 'test-edk';
      },
    });
    const reader = createClient();
    const seenByReader: Array<{ content: string; encryptedDataKey?: string; source?: string }> = [];
    reader.addConfigFilter({
      name: 'capture',
      order: 0,
      onResponse(ctx) {
        seenByReader.push({
          content: ctx.content,
          encryptedDataKey: ctx.encryptedDataKey,
          source: ctx.source,
        });
      },
    });
    const failing = createClient();
    failing.addConfigFilter({
      name: 'failing',
      order: 0,
      async onPublish() {
        throw new Error('publish filter rejected');
      },
    });
    try {
      await Promise.all([filtered.ready(), reader.ready(), failing.ready()]);

      assert.strictEqual(await filtered.publishSingle(dataId, GROUP, 'v1', { type: 'text' }), true);
      await waitUntilValue(
        () => reader.getConfig(dataId, GROUP),
        'v1|suffix',
        'fresh client to read filtered content',
      );
      assert.strictEqual(await reader.getConfig(dataId, GROUP), 'v1|suffix');
      assert(
        seenByReader.some(
          (seen) =>
            seen.content === 'v1|suffix' &&
            seen.encryptedDataKey === 'test-edk' &&
            seen.source === 'server',
        ),
        'reader filter should receive the published data key and transformed content',
      );

      assert.strictEqual(
        await filtered.publishConfigCas(dataId, GROUP, 'v2', md5('v1|suffix'), { type: 'text' }),
        true,
      );
      await waitUntilValue(
        () => reader.getConfig(dataId, GROUP),
        'v2|suffix',
        'CAS publish with transformed md5 to be visible',
      );

      await assert.rejects(
        () => failing.publishSingle(dataId, GROUP, 'v3'),
        /publish filter rejected/,
      );
      await assert.rejects(
        () => failing.publishConfigCas(dataId, GROUP, 'v3', md5('v2|suffix')),
        /publish filter rejected/,
      );
      assert.strictEqual(
        await reader.getConfig(dataId, GROUP),
        'v2|suffix',
        'a failing filter must leave the server value unchanged',
      );
    } finally {
      try {
        await reader.remove(dataId, GROUP);
      } catch (_error) {
        // best-effort cleanup
      }
      await closeAll([filtered, reader, failing]);
    }
  });

  it('[CFG-11] delivers initial subscribe value, cross-client updates and deletion', async function () {
    this.timeout(90000);
    const dataId = uniqueDataId('push');
    const subscriber = createClient();
    const publisher = createClient();
    try {
      await Promise.all([subscriber.ready(), publisher.ready()]);
      assert.strictEqual(await publisher.publishSingle(dataId, GROUP, 'v1'), true);
      await waitUntilValue(
        () => publisher.getConfig(dataId, GROUP),
        'v1',
        'initial config to be readable',
      );

      const deliveries: Array<string | null> = [];
      subscriber.subscribe({ dataId, group: GROUP }, (content) => {
        deliveries.push(content);
      });
      await waitUntil(() => deliveries.includes('v1'), 'first subscription delivery');
      assert.strictEqual(deliveries[0], 'v1');

      assert.strictEqual(await publisher.publishSingle(dataId, GROUP, 'v2'), true);
      await waitUntil(() => deliveries.includes('v2'), 'pushed update delivery');
      assert.strictEqual(await publisher.remove(dataId, GROUP), true);
      await waitUntil(
        () => deliveries.length > 0 && deliveries[deliveries.length - 1] === null,
        'deletion delivery',
      );
      assert(deliveries.includes('v2'), 'update must be delivered before deletion');
    } finally {
      subscriber.unSubscribe({ dataId, group: GROUP });
      try {
        await publisher.remove(dataId, GROUP);
      } catch (_error) {
        // best-effort cleanup
      }
      await closeAll([subscriber, publisher]);
    }
  });

  it('[CFG-02] rejects blank content and returns null for missing configs', async function () {
    this.timeout(60000);
    const dataId = uniqueDataId('blank');
    const client = createClient();
    try {
      await client.ready();
      // Nacos 3.3 rejects blank content, so the config is never created and reads
      // as null rather than an empty string.
      await assert.rejects(
        () => client.publishSingle(dataId, GROUP, ''),
        (error: unknown) =>
          error instanceof NacosServerError && /content is blank/i.test(error.message),
      );
      assert.strictEqual(await client.getConfig(dataId, GROUP), null);

      assert.strictEqual(await client.publishSingle(dataId, GROUP, 'present'), true);
      await waitUntilValue(
        () => client.getConfig(dataId, GROUP),
        'present',
        'published config to be readable',
      );
      assert.strictEqual(await client.remove(dataId, GROUP), true);
      await waitUntilValue(
        () => client.getConfig(dataId, GROUP),
        null,
        'removed config to read back as null',
      );
    } finally {
      try {
        await client.remove(dataId, GROUP);
      } catch (_error) {
        // best-effort cleanup
      }
      await closeAll([client]);
    }
  });

  it('[CFG-07] serves the cached snapshot when the server is unreachable', async function () {
    this.timeout(90000);
    const dataId = uniqueDataId('snapshot');
    const cacheDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nacos-pipeline-'));
    const online = createClient({ cacheDir });
    let offline: NacosConfigClient | null = null;
    try {
      await online.ready();
      assert.strictEqual(await online.publishSingle(dataId, GROUP, 'cached-value'), true);
      await waitUntilValue(
        () => online.getConfig(dataId, GROUP),
        'cached-value',
        'online config read to populate the snapshot',
      );

      const localReads: Array<{
        dataId: string;
        group: string;
        namespace: string;
        source: string;
      }> = [];
      offline = createClient({
        cacheDir,
        serverAddr: '127.0.0.1:1',
        requestTimeout: 1000,
      });
      offline.on('localRead', (info) => {
        localReads.push(info);
      });
      await offline.ready();
      assert.strictEqual(await offline.getConfig(dataId, GROUP), 'cached-value');
      assert.deepStrictEqual(localReads, [
        { dataId, group: GROUP, namespace: 'public', source: 'snapshot' },
      ]);
    } finally {
      if (offline) {
        await closeAll([offline]);
      }
      try {
        await online.remove(dataId, GROUP);
      } catch (_error) {
        // best-effort cleanup
      }
      await closeAll([online]);
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
