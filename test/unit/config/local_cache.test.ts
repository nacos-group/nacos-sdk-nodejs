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
import { HttpAgent } from '../../../packages/client/src/config/http_agent';
import { KeyedAsyncQueue } from '../../../packages/client/src/config/keyed_queue';
import { createDefaultConfiguration } from '../../support/config';
import * as path from 'path';
import * as mm from 'mm';
import * as assert from 'assert';

const fs = require('mz/fs');
const rawFs = require('fs');
const { mkdirp, rimraf } = require('mz-modules');

const cacheDir = path.join(__dirname, '.cache_local');

/** 确定性测试用的可外部结算 Promise。 */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value?: T) => void;
  reject: (err: any) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value?: T) => void;
  let reject: (err: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res as any;
    reject = rej;
  });
  return { promise, resolve: resolve!, reject: reject! };
}

/**
 * 排干事件循环：连续若干轮 setImmediate，确保所有已就绪的 micro/macro task 结算。
 * 不依赖具体时长（非 sleep 定时），仅用于在所有 deferred 结算后让链式回调收敛。
 */
async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** 用内存 Map 替换快照读写，使 get/save/delete 成为确定性 microtask（无真实 fs 时序）。 */
function memSnapshot(client: any): Map<string, string> {
  const store = new Map<string, string>();
  mm(client.snapshot, 'get', async (key: string) => (store.has(key) ? store.get(key) : null));
  mm(client.snapshot, 'save', async (key: string, value: string) => {
    if (!value) {
      store.delete(key);
    } else {
      store.set(key, value);
    }
  });
  mm(client.snapshot, 'delete', async (key: string) => {
    store.delete(key);
  });
  mm(client.snapshot, 'getFailover', async () => null);
  mm(client.snapshot, 'getFailoverMtime', async () => null);
  return store;
}

function createClient(): ClientWorker {
  const configuration = createDefaultConfiguration({
    serverAddr: '127.0.0.1:8848',
    namespace: '',
    cacheDir,
  });
  const snapshot = new Snapshot({ configuration });
  const serverMgr = new ServerListManager({ configuration });
  const httpAgent = new HttpAgent({ configuration });
  configuration.merge({ snapshot, serverMgr, httpAgent });
  return new ClientWorker({ configuration });
}

describe('test/local_cache.test.ts', () => {
  afterEach(async () => {
    mm.restore();
    await rimraf(cacheDir);
  });

  describe('getConfig with failover', () => {
    it('should return failover content without calling server', async () => {
      const client = createClient();
      const snapshotKey = (client as any).getSnapshotKeyEncoded('fo-data-id', 'fo-group');
      const failoverFile = (client.snapshot as any).getFailoverFile(snapshotKey);
      await mkdirp(path.dirname(failoverFile));
      await fs.writeFile(failoverFile, 'emergency-config');

      let serverCalled = false;
      mm(client.httpAgent, 'request', async () => {
        serverCalled = true;
        return 'server-config';
      });
      const content = await client.getConfig('fo-data-id', 'fo-group');
      assert(content === 'emergency-config');
      assert(serverCalled === false);
    });

    it('should fall back to server when failover file absent', async () => {
      const client = createClient();
      mm(client.httpAgent, 'request', async () => 'server-config');
      const content = await client.getConfig('no-fo-data-id', 'fo-group');
      assert(content === 'server-config');
    });

    it('should ignore non-file failover path (directory)', async () => {
      const client = createClient();
      const snapshotKey = (client as any).getSnapshotKeyEncoded('dir-data-id', 'fo-group');
      const failoverFile = (client.snapshot as any).getFailoverFile(snapshotKey);
      await mkdirp(failoverFile);

      const calls = { server: false };
      mm(client.httpAgent, 'request', async () => {
        calls.server = true;
        return 'server-config';
      });
      const content = await client.getConfig('dir-data-id', 'fo-group');
      assert(content === 'server-config');
      assert(calls.server === true);
    });
  });

  describe('snapshot lifecycle', () => {
    it('should delete snapshot when server responds 404', async () => {
      const client = createClient();
      const snapshotKey = (client as any).getSnapshotKeyEncoded('gone-data-id', 'fo-group');
      // 预置一份过期快照
      await client.snapshot.save(snapshotKey, 'stale-content');
      assert((await client.snapshot.get(snapshotKey)) === 'stale-content');

      mm(client.httpAgent, 'request', async () => null);
      const content = await client.getConfig('gone-data-id', 'fo-group');
      assert(content === null);
      assert((await client.snapshot.get(snapshotKey)) === null);
    });

    it('should delete snapshot on remove()', async () => {
      const client = createClient();
      const snapshotKey = (client as any).getSnapshotKeyEncoded('rm-data-id', 'fo-group');
      await client.snapshot.save(snapshotKey, 'to-be-removed');

      mm(client.httpAgent, 'request', async () => 'true');
      await client.remove('rm-data-id', 'fo-group');
      assert((await client.snapshot.get(snapshotKey)) === null);
    });
  });

  describe('checkLocalFailover (subscription hot switch)', () => {
    function seedSubscription(client: ClientWorker, dataId: string, group: string) {
      const key = (client as any).formatKey({ dataId, group });
      (client as any).subscriptions.set(key, { dataId, group, md5: null, content: null });
      return key;
    }

    function nextEmit(client: ClientWorker, key: string): Promise<string> {
      return new Promise((resolve) => client.once(key, resolve));
    }

    it('should switch to failover content when file is created', async () => {
      const client = createClient();
      const key = seedSubscription(client, 'hot-data-id', 'fo-group');
      const snapshotKey = (client as any).getSnapshotKeyEncoded('hot-data-id', 'fo-group');
      const failoverFile = (client.snapshot as any).getFailoverFile(snapshotKey);

      await (client as any).checkLocalFailover();
      const item = (client as any).subscriptions.get(key);
      assert(item.useFailover !== true);

      await mkdirp(path.dirname(failoverFile));
      await fs.writeFile(failoverFile, 'failover-v1');
      const emitted = nextEmit(client, key);
      await (client as any).checkLocalFailover();
      assert((await emitted) === 'failover-v1');
      assert(item.useFailover === true);
      assert(item.content === 'failover-v1');
    });

    it('should reload failover content when file changes', async () => {
      const client = createClient();
      const key = seedSubscription(client, 'hot-data-id2', 'fo-group');
      const snapshotKey = (client as any).getSnapshotKeyEncoded('hot-data-id2', 'fo-group');
      const failoverFile = (client.snapshot as any).getFailoverFile(snapshotKey);
      await mkdirp(path.dirname(failoverFile));
      await fs.writeFile(failoverFile, 'failover-v1');
      await (client as any).checkLocalFailover();

      await fs.writeFile(failoverFile, 'failover-v2');
      // 强制 mtime 前进，避免毫秒级写入落在同一时刻
      const future = new Date(Date.now() + 5000);
      rawFs.utimesSync(failoverFile, future, future);

      const emitted = nextEmit(client, key);
      await (client as any).checkLocalFailover();
      assert((await emitted) === 'failover-v2');
      const item = (client as any).subscriptions.get(key);
      assert(item.content === 'failover-v2');
    });

    it('should switch back to server mode when file is deleted', async () => {
      const client = createClient();
      const key = seedSubscription(client, 'hot-data-id3', 'fo-group');
      const snapshotKey = (client as any).getSnapshotKeyEncoded('hot-data-id3', 'fo-group');
      const failoverFile = (client.snapshot as any).getFailoverFile(snapshotKey);
      await mkdirp(path.dirname(failoverFile));
      await fs.writeFile(failoverFile, 'failover-v1');
      await (client as any).checkLocalFailover();
      const item = (client as any).subscriptions.get(key);
      assert(item.useFailover === true);

      await rimraf(failoverFile);
      await (client as any).checkLocalFailover();
      assert(item.useFailover === false);
      assert(item.failoverVersion === null);
    });

    it('should exclude failover-mode keys from server probe', async () => {
      const client = createClient();
      const failoverKey = seedSubscription(client, 'probe-skip-data-id', 'fo-group');
      seedSubscription(client, 'probe-keep-data-id', 'fo-group');
      // 通过真实 failover 文件进入 failover 模式
      const snapshotKey = (client as any).getSnapshotKeyEncoded('probe-skip-data-id', 'fo-group');
      const failoverFile = (client.snapshot as any).getFailoverFile(snapshotKey);
      await mkdirp(path.dirname(failoverFile));
      await fs.writeFile(failoverFile, 'failover-content');

      let captured: Parameters<HttpAgent['request']>[1];
      mm(
        client.httpAgent,
        'request',
        async (...[_path, options]: Parameters<HttpAgent['request']>) => {
          captured = options;
          return '';
        },
      );
      await (client as any).checkServerConfigInfo();

      assert((client as any).subscriptions.get(failoverKey).useFailover === true);
      assert(captured);
      assert(captured.data);
      const probing = captured.data['Listening-Configs'];
      assert(typeof probing === 'string');
      assert(probing.includes('probe-keep-data-id'));
      assert(!probing.includes('probe-skip-data-id'));
    });
  });

  describe('HTTP empty-probe bounded delay (checkServerConfigInfo)', () => {
    // 隔离 checkServerConfigInfo：屏蔽 checkLocalFailover 的副作用，直接编排订阅项的 useFailover
    function seedHttp(client: any, dataId: string, group: string, useFailover: boolean) {
      const key = client.formatKey({ dataId, group });
      client.subscriptions.set(key, {
        dataId,
        group,
        md5: 'md5-' + dataId,
        content: 'c',
        useFailover,
      });
    }

    it('P2-3: all-failover round sends no HTTP request but awaits one bounded delay', async () => {
      const client = createClient();
      mm(client as any, 'checkLocalFailover', async () => {});
      let reqCount = 0;
      mm(client.httpAgent, 'request', async () => {
        reqCount++;
        return '';
      });
      let delayCount = 0;
      mm(client as any, 'waitBeforeNextLocalCheck', async () => {
        delayCount++;
      });
      seedHttp(client as any, 'p23-fo1', 'g', true);
      seedHttp(client as any, 'p23-fo2', 'g', true);

      await (client as any).checkServerConfigInfo();
      assert(reqCount === 0);
      assert(delayCount === 1);
    });

    it('P2-3: mixed failover/server sends only server keys and no delay', async () => {
      const client = createClient();
      mm(client as any, 'checkLocalFailover', async () => {});
      let captured = '';
      mm(client.httpAgent, 'request', async (_path: string, options: any) => {
        captured = options.data[(client as any).listenerDataKey];
        return '';
      });
      let delayCount = 0;
      mm(client as any, 'waitBeforeNextLocalCheck', async () => {
        delayCount++;
      });
      seedHttp(client as any, 'p23-fo', 'g', true);
      seedHttp(client as any, 'p23-srv', 'g', false);

      await (client as any).checkServerConfigInfo();
      assert(delayCount === 0);
      assert(captured.indexOf('p23-srv') >= 0);
      assert(captured.indexOf('p23-fo') < 0);
    });

    it('P2-3: no-failover round issues an HTTP request and no delay', async () => {
      const client = createClient();
      mm(client as any, 'checkLocalFailover', async () => {});
      let reqCount = 0;
      mm(client.httpAgent, 'request', async () => {
        reqCount++;
        return '';
      });
      let delayCount = 0;
      mm(client as any, 'waitBeforeNextLocalCheck', async () => {
        delayCount++;
      });
      seedHttp(client as any, 'p23-normal', 'g', false);

      await (client as any).checkServerConfigInfo();
      assert(reqCount === 1);
      assert(delayCount === 0);
    });
  });

  describe('get/remove interleave (shared snapshot lock)', () => {
    it('HTTP: in-flight get finishing after remove must not resurrect snapshot', async () => {
      const client = createClient();
      const store = memSnapshot(client);
      const encodedKey = (client as any).getSnapshotKeyEncoded('io-data-id', 'fo-group');
      const fetchGate = deferred<string>();
      mm(client.httpAgent, 'request', async (_path: string, options: any) => {
        if (options && options.method === 'DELETE') {
          return 'true';
        }
        return await fetchGate.promise;
      });

      const getP = client.getConfig('io-data-id', 'fo-group');
      await flush();
      const removeP = client.remove('io-data-id', 'fo-group');
      await flush();
      fetchGate.resolve('server-config');
      await Promise.all([getP, removeP]);
      await flush();
      assert(store.has(encodedKey) === false);
    });
  });

  describe('KeyedAsyncQueue', () => {
    it('should run same-key tasks FIFO and serially', async () => {
      const q = new KeyedAsyncQueue();
      const order: number[] = [];
      const d1 = deferred<void>();
      const p1 = q.run('k', async () => {
        order.push(1);
        await d1.promise;
        order.push(11);
      });
      const p2 = q.run('k', async () => {
        order.push(2);
      });
      // p1 尚未结算，p2 不得开始
      await flush();
      assert.deepStrictEqual(order, [1]);
      d1.resolve();
      await Promise.all([p1, p2]);
      assert.deepStrictEqual(order, [1, 11, 2]);
    });

    it('should run different-key tasks in parallel', async () => {
      const q = new KeyedAsyncQueue();
      const order: string[] = [];
      const dA = deferred<void>();
      const pA = q.run('a', async () => {
        order.push('a-start');
        await dA.promise;
        order.push('a-end');
      });
      const pB = q.run('b', async () => {
        order.push('b');
      });
      // key b 不必等待 key a
      await pB;
      assert(order.indexOf('b') >= 0);
      assert(order.indexOf('a-end') < 0);
      dA.resolve();
      await pA;
      assert(order.indexOf('a-end') >= 0);
    });

    it('should not let a failed task block subsequent same-key tasks', async () => {
      const q = new KeyedAsyncQueue();
      const order: number[] = [];
      const p1 = q.run('k', async () => {
        order.push(1);
        throw new Error('boom');
      });
      const p2 = q.run('k', async () => {
        order.push(2);
        return 'ok';
      });
      let err: any;
      try {
        await p1;
      } catch (e) {
        err = e;
      }
      assert(err && err.message === 'boom');
      assert((await p2) === 'ok');
      assert.deepStrictEqual(order, [1, 2]);
    });

    it('should clean up the map entry after a key drains', async () => {
      const q = new KeyedAsyncQueue();
      assert(q.size === 0);
      await q.run('k', async () => 'done');
      await flush();
      assert(q.size === 0);
    });
    it('should wait for every runMany key without blocking unrelated keys', async () => {
      const q = new KeyedAsyncQueue();
      const order: string[] = [];
      const dA = deferred<void>();
      const pA = q.run('a', async () => {
        order.push('a1-start');
        await dA.promise;
        order.push('a1-end');
      });
      const dB = deferred<void>();
      const pB = q.run('b', async () => {
        order.push('b1-start');
        await dB.promise;
        order.push('b1-end');
      });
      const pMany = q.runMany(['a', 'b', 'a'], async () => {
        order.push('many-start');
        return 'many';
      });
      const pC = q.run('c', async () => {
        order.push('c');
      });
      const pA2 = q.run('a', async () => {
        order.push('a2');
      });

      await pC;
      assert(order.includes('c'));
      assert(!order.includes('many-start'), 'runMany must wait for all listed keys');
      assert(!order.includes('a2'), 'a task after runMany must wait for it');

      dA.resolve();
      await flush();
      assert(!order.includes('many-start'), 'runMany must wait for the slowest listed key');
      dB.resolve();

      assert.strictEqual(await pMany, 'many');
      await Promise.all([pA, pB, pA2]);
      assert(order.indexOf('many-start') > order.indexOf('a1-end'));
      assert(order.indexOf('many-start') > order.indexOf('b1-end'));
      assert(order.indexOf('a2') > order.indexOf('many-start'));
      await flush();
      assert(q.size === 0);
    });

    it('should isolate a failed runMany task and clean up all of its keys', async () => {
      const q = new KeyedAsyncQueue();
      const order: string[] = [];
      const failure = new Error('many failed');
      const pMany = q.runMany(['a', 'a', 'b'], async () => {
        order.push('many');
        throw failure;
      });
      const pA = q.run('a', async () => {
        order.push('a');
        return 'a';
      });
      const pB = q.run('b', async () => {
        order.push('b');
        return 'b';
      });

      let caught: unknown;
      try {
        await pMany;
      } catch (error) {
        caught = error;
      }
      assert.strictEqual(caught, failure);
      assert.deepStrictEqual(await Promise.all([pA, pB]), ['a', 'b']);
      assert(order.indexOf('a') > order.indexOf('many'));
      assert(order.indexOf('b') > order.indexOf('many'));
      await flush();
      assert(q.size === 0);
      assert.strictEqual(await q.runMany([], async () => 'empty'), 'empty');
    });
  });
});
