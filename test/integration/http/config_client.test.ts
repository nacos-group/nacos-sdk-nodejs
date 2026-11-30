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

const mm = require('mm');
const assert = require('assert');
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
  let client;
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
    assert(client.snapshot);
    assert(client.serverMgr);
  });

  it('should listen error', (done) => {
    done = pedding(done, 2);
    client.on('error', (err) => {
      assert(err.message === 'mock error');
      done();
    });
    client.snapshot.emit('error', new Error('mock error'));
    client.serverMgr.emit('error', new Error('mock error'));
  });

  it('should remove config ok', async () => {
    const dataId = `test-data-id-${runId}`;
    await client.publishSingle(dataId, 'test-group', 'hello');
    await waitUntil(async () => (await client.getConfig(dataId, 'test-group')) === 'hello');

    let deleted = false;
    let received = false;
    client.subscribe({ dataId, group: 'test-group' }, (content) => {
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

  xit('should batchGetConfig ok', async () => {
    const ret = await client.batchGetConfig(['com.taobao.hsf.redis'], 'HSF');
    assert(Array.isArray(ret) && ret.length > 0);
  });

  xit('should batchQuery ok', async () => {
    const ret = await client.batchQuery(['com.taobao.hsf.redis'], 'HSF');
    assert(Array.isArray(ret) && ret.length > 0);
  });

  xit('should publishAggr & removeAggr ok', async () => {
    let isSuccess = await client.publishAggr(
      'NS_DIAMOND_SUBSCRIPTION_TOPIC_chenwztest',
      'DEFAULT_GROUP',
      'somebody-pub-test',
      'xx xx',
    );
    assert(isSuccess === true);
    await sleep(1000);
    let content = await client.getConfig(
      'NS_DIAMOND_SUBSCRIPTION_TOPIC_chenwztest',
      'DEFAULT_GROUP',
    );
    assert(content === 'xx xx');

    isSuccess = await client.removeAggr(
      'NS_DIAMOND_SUBSCRIPTION_TOPIC_chenwztest',
      'DEFAULT_GROUP',
      'somebody-pub-test2',
    );
    assert(isSuccess === true);

    isSuccess = await client.publishAggr(
      'NS_DIAMOND_SUBSCRIPTION_TOPIC_unicode',
      'DEFAULT_GROUP',
      'somebody-pub-test',
      '宗羽',
    );
    assert(isSuccess === true);
    content = await client.getConfig('NS_DIAMOND_SUBSCRIPTION_TOPIC_unicode', 'DEFAULT_GROUP');
    assert(content === '宗羽');
  });

  describe('invalid parameters', () => {
    it('should throw when subscribe with invalid dataId or group', () => {
      try {
        client.subscribe(
          {
            dataId: 'xxx xxx',
          },
          () => {},
        );
      } catch (err) {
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
        assert(
          err.message.indexOf('only allow digital, letter and symbols in [ "_", "-", ".", ":" ]') >
            -1,
        );
      }
    });
  });

  it('support custom httpAgent', async () => {
    class CustomHttpAgent {}
    assert(client.httpAgent instanceof HttpAgent);
    const customClient = new DataClient({
      appName: 'test',
      serverAddr: SERVER_ADDR,
      namespace: '',
      transport: 'http',
      httpclient,
      httpAgent: CustomHttpAgent,
    });
    try {
      assert((customClient as any).httpAgent instanceof CustomHttpAgent);
    } finally {
      await customClient.close();
    }
  });
});
