/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { NacosConfigClient, ClientOptions } from '../../../packages/client/src';

async function waitFor(check: () => boolean | Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

describe('public HTTP config client', () => {
  it('HTTP-01: public wrapper publishes, queries, CAS-updates, subscribes and removes', async function () {
    this.timeout(120000);
    const options = {
      serverAddr: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
      namespace: '',
      transport: 'http' as const,
      cluster: (DataClient: new (options: ClientOptions) => unknown) => ({
        create: (options: ClientOptions) => new DataClient(options),
      }),
    };
    const client = new NacosConfigClient(options);
    const dataId = `public.config.${randomUUID()}`;
    const group = 'DEFAULT_GROUP';
    const registration = { dataId, group };
    const updates: (string | null)[] = [];
    const listener = (content: string | null): void => {
      updates.push(content);
    };
    try {
      await client.ready();
      assert.equal(await client.publishSingle(dataId, group, 'first'), true);
      await waitFor(
        async () => (await client.getConfig(dataId, group)) === 'first',
        'published value was not readable',
      );
      client.subscribe(registration, listener);
      await waitFor(
        () => updates.includes('first'),
        'public subscription did not deliver the first value',
      );
      const md5 = createHash('md5').update('first').digest('hex');
      assert.equal(await client.publishConfigCas(dataId, group, 'second', md5), true);
      await waitFor(
        () => updates.includes('second'),
        'public subscription did not deliver the CAS update',
      );
      assert.equal(await client.getConfig(dataId, group), 'second');
      assert.equal(await client.remove(dataId, group), true);
      await waitFor(() => updates.includes(null), 'public subscription did not deliver removal');
    } finally {
      try {
        client.unSubscribe(registration, listener);
        await client.remove(dataId, group);
      } finally {
        await client.close();
      }
    }
  });
});
