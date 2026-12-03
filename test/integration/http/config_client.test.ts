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
import { DataClient } from '../../../packages/client/src/config/client';
import { HttpAgent } from '../../../packages/client/src/config/http_agent';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { ClientOptions } from '../../../packages/client/src/config/interface';

const mm = require('mm');
import * as assert from 'assert';
const pedding = require('pedding');
const httpclient = require('urllib');
const { sleep } = require('mz-modules');

const SERVER_ADDR = process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848';
const runId = `${process.versions.node}.${Date.now()}`;

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeout = 15000,
  interval = 200,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

describe('test/client.test.ts', () => {
  let client: DataClient;
  before(async () => {
    client = new DataClient({
      appName: 'test',
      serverAddr: SERVER_ADDR,
      namespace: '',
      transport: 'http',
      httpclient,
    });
  });
  after(() => {
    client.close();
  });
  afterEach(mm.restore);

  it('should have proper properties', () => {
    assert(client.httpclient === httpclient);
    assert(client.appName);
    assert((client as unknown as { snapshot: Snapshot }).snapshot);
    assert((client as unknown as { serverMgr: ServerListManager }).serverMgr);
  });

  it('should listen error', (done) => {
    done = pedding(done, 2);
    client.on('error', (err: unknown) => {
      assert(err instanceof Error);
      assert(err.message === 'mock error');
      done();
    });
    (client as unknown as { snapshot: Snapshot }).snapshot.emit('error', new Error('mock error'));
    (client as unknown as { serverMgr: ServerListManager }).serverMgr.emit(
      'error',
      new Error('mock error'),
    );
  });

  it('should remove config ok', async () => {
    const dataId = `test-data-id-${runId}`;
    await client.publishSingle(dataId, 'test-group', 'hello');
    await waitUntil(async () => (await client.getConfig(dataId, 'test-group')) === 'hello');

    let deleted = false;
    let received = false;
    client.subscribe({ dataId, group: 'test-group' }, (content: string | null) => {
      if (content === null) {
        deleted = true;
      } else {
        received = true;
      }
    });
    await waitUntil(() => received);

    await client.remove(dataId, 'test-group');
    await waitUntil(() => deleted);
    assert(deleted, 'removing the config delivers null to the listener');
    client.unSubscribe({ dataId, group: 'test-group' });
  });

  it('HTTP-02: batchGetConfig preserves its legacy null stub result', async () => {
    const ret = await client.batchGetConfig(['legacy-batch'], 'DEFAULT_GROUP');
    assert.strictEqual(ret, null);
  });

  it('HTTP-02: batchQuery preserves its legacy null stub result', async () => {
    const ret = await client.batchQuery(['legacy-batch'], 'DEFAULT_GROUP');
    assert.strictEqual(ret, null);
  });

  it('HTTP-02: aggregate operations preserve legacy true/null stub results', async () => {
    assert.strictEqual(
      await client.publishAggr('legacy-aggregate', 'DEFAULT_GROUP', 'datum', 'value'),
      true,
    );
    assert.strictEqual(await client.removeAggr('legacy-aggregate', 'DEFAULT_GROUP', 'datum'), null);
  });

  describe('invalid parameters', () => {
    it('should throw when subscribe with invalid dataId or group', () => {
      try {
        client.subscribe(
          {
            dataId: 'xxx xxx',
          } as unknown as Parameters<DataClient['subscribe']>[0],
          () => {},
        );
      } catch (err) {
        assert(err instanceof Error);
        assert(
          err.message.indexOf('only allow digital, letter and symbols in [ "_", "-", ".", ":" ]') >
            -1,
        );
      }
      try {
        client.subscribe(
          {
            dataId: 'dataId',
            group: 'DEFAULT GROUP',
          },
          function () {},
        );
        assert(false, 'should not run this!');
      } catch (err) {
        assert(err instanceof Error);
        assert(
          err.message.indexOf('only allow digital, letter and symbols in [ "_", "-", ".", ":" ]') >
            -1,
        );
      }
    });
  });

  it('support custom httpAgent', async () => {
    class CustomHttpAgent {}
    assert((client as unknown as { httpAgent: HttpAgent }).httpAgent instanceof HttpAgent);
    const customClient = new DataClient({
      appName: 'test',
      serverAddr: SERVER_ADDR,
      namespace: '',
      transport: 'http',
      httpclient,
      httpAgent: CustomHttpAgent as unknown as ClientOptions['httpAgent'],
    });
    try {
      assert((customClient as any).httpAgent instanceof CustomHttpAgent);
    } finally {
      await customClient.close();
    }
  });
});
