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
  expected: string,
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

describe('test/integration/grpc/isolation.test.ts', () => {
  it('[ISO-05] closing one client leaves another client running', async function () {
    this.timeout(60000);
    const live = new NacosConfigClient({
      serverAddr: `${NACOS_HOST}:${NACOS_PORT}`,
      namespace: '',
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
      logger,
    });
    // A second client with its own runtime pointing at an unreachable server.
    // Config resolves ready() on an unreachable server, so this client is usable
    // as an isolated neighbour without requiring a second Nacos instance.
    const neighbour = new NacosConfigClient({
      serverAddr: '127.0.0.1:1',
      namespace: 'iso-neighbour',
      logger,
    });
    neighbour.on('error', () => {
      /* the unreachable server is expected to emit */
    });
    const dataId = uniqueDataId('config.isolation');
    const group = 'DEFAULT_GROUP';
    try {
      await Promise.all([live.ready(), neighbour.ready()]);
      assert.equal(await live.publishSingle(dataId, group, 'live-value'), true);
      await waitForValue(() => live.getConfig(dataId, group), 'live-value');
      await neighbour.close();
      assert.equal(await live.getConfig(dataId, group), 'live-value');
      assert.equal(live.isReady, true);
    } finally {
      try {
        await live.remove(dataId, group);
      } catch (_error) {
        // best-effort cleanup
      }
      await live.close();
      await neighbour.close();
    }
  });
});
