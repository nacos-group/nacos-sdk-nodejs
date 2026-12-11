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
import { NacosConfigClient } from '../../../packages/client/src';
import { NacosAuthError } from '../../../packages/client/src/common/errors';

const logger = console;
const NACOS_HOST = process.env.NACOS_HOST || '127.0.0.1';
const NACOS_PORT = process.env.NACOS_PORT || '8848';
const NACOS_USERNAME = process.env.NACOS_USERNAME || 'nacos';
const NACOS_PASSWORD = process.env.NACOS_PASSWORD || 'nacos';

function uniqueDataId(prefix: string): string {
  return `nodejs.${prefix}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
}

async function waitForValue(
  read: () => Promise<string | null>,
  expected: string | null,
  timeout = 15000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((await read()) === expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`config did not become readable as ${JSON.stringify(expected)}`);
}

describe('test/integration/grpc/config_handshake.test.ts', () => {
  it('[LC-02][CFG-01] logs in and serves config through the public gRPC client', async function () {
    this.timeout(60000);
    const client = new NacosConfigClient({
      serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
      namespace: '',
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
      logger,
    });
    const dataId = uniqueDataId('config.handshake');
    const group = 'DEFAULT_GROUP';
    try {
      await client.ready();
      assert.equal(await client.publishSingle(dataId, group, 'handshake-value'), true);
      await waitForValue(() => client.getConfig(dataId, group), 'handshake-value');
      assert.equal(await client.getConfig(dataId, group), 'handshake-value');
    } finally {
      try {
        await client.remove(dataId, group);
      } catch (_error) {
        // best-effort cleanup
      }
      await client.close();
    }
  });

  it('[CFG-02][CFG-03] returns null after removal and treats a repeated removal as success', async function () {
    this.timeout(60000);
    const client = new NacosConfigClient({
      serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
      namespace: '',
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
      logger,
    });
    const dataId = uniqueDataId('config.remove');
    const group = 'DEFAULT_GROUP';
    try {
      await client.ready();
      assert.equal(await client.publishSingle(dataId, group, 'to-be-removed'), true);
      await waitForValue(() => client.getConfig(dataId, group), 'to-be-removed');

      assert.equal(await client.remove(dataId, group), true);
      await waitForValue(() => client.getConfig(dataId, group), null);
      assert.equal(await client.getConfig(dataId, group), null);
      assert.equal(
        await client.remove(dataId, group),
        true,
        'removing a missing config is idempotent',
      );
    } finally {
      try {
        await client.remove(dataId, group);
      } catch (_error) {
        // best-effort cleanup
      }
      await client.close();
    }
  });

  it('[ERR-03] rejects a stale CAS md5 and accepts the current one', async function () {
    this.timeout(60000);
    const client = new NacosConfigClient({
      serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
      namespace: '',
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
      logger,
    });
    const dataId = uniqueDataId('config.cas');
    const group = 'DEFAULT_GROUP';
    const initial = 'cas-initial';
    const staleMd5 = crypto.createHash('md5').update('cas-stale').digest('hex');
    const currentMd5 = crypto.createHash('md5').update(initial).digest('hex');
    try {
      await client.ready();
      assert.equal(await client.publishSingle(dataId, group, initial), true);
      await waitForValue(() => client.getConfig(dataId, group), initial);

      assert.equal(await client.publishConfigCas(dataId, group, 'cas-rejected', staleMd5), false);
      assert.equal(await client.getConfig(dataId, group), initial);

      assert.equal(await client.publishConfigCas(dataId, group, 'cas-accepted', currentMd5), true);
      await waitForValue(() => client.getConfig(dataId, group), 'cas-accepted');
    } finally {
      try {
        await client.remove(dataId, group);
      } catch (_error) {
        // best-effort cleanup
      }
      await client.close();
    }
  });

  it('[AUTH-04] rejects ready when the server rejects the credentials', async function () {
    this.timeout(60000);
    const client = new NacosConfigClient({
      serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
      namespace: '',
      username: NACOS_USERNAME,
      password: 'definitely-not-the-password',
      logger,
    });
    client.on('error', () => {
      /* the rejection is asserted through ready() */
    });
    try {
      await assert.rejects(
        () => client.ready(),
        (error: unknown) => error instanceof NacosAuthError,
      );
    } finally {
      await client.close();
    }
  });
});
