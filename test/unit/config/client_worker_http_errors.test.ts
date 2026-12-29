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

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as mm from 'mm';
import { once } from 'events';
import { ClientWorker } from '../../../packages/client/src/config/client_worker';
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { HttpAgent } from '../../../packages/client/src/config/http_agent';
import { createDefaultConfiguration } from '../../support/config';
import type { ConfigResponseDecoder } from '../../../packages/client/src/config/interface';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  // Drain scheduled errors/callbacks, not wall-clock time.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// These are frozen HTTP errors, not the planned gRPC NacosError model.
// Internal unit coverage supplements, but does not complete, HTTP-01/HTTP-02 integration.
describe('HTTP-02: legacy ClientWorker controlled HTTP errors', () => {
  let client: ClientWorker;
  let serverMgr: ServerListManager;
  let store: Map<string, string>;
  let requests: { url: string; options: any }[];
  let respond: (options: any) => Promise<any>;
  let now: number;
  let timers: Map<object, { delay: number; run: () => void }>;

  function createClient(overrides: any = {}): void {
    const configuration = createDefaultConfiguration({
      serverAddr: 'unit.invalid:8848',
      namespace: '',
      cacheDir: `${__dirname}/.unused_http_errors`,
      requestTimeout: 10,
      httpclient: {
        request: async (url: string, options: any) => {
          requests.push({ url, options });
          return respond(options);
        },
      },
      ...overrides,
    });
    const snapshot = new Snapshot({ configuration });
    mm(snapshot, 'get', async (key: string) => store.get(key) ?? null);
    mm(snapshot, 'save', async (key: string, value: string) => {
      store.set(key, value);
    });
    mm(snapshot, 'delete', async (key: string) => {
      store.delete(key);
    });
    mm(snapshot, 'getFailover', async () => null);
    mm(snapshot, 'getFailoverMtime', async () => null);
    configuration.merge({ snapshot });
    serverMgr = new ServerListManager({ configuration });
    const httpAgent = new HttpAgent({ configuration });
    configuration.merge({ serverMgr, httpAgent });
    client = new ClientWorker({ configuration });
  }

  beforeEach(() => {
    store = new Map();
    requests = [];
    now = 1000;
    timers = new Map();
    mm(Date, 'now', () => now);
    mm(global, 'setTimeout', (callback: () => void, delay: number) => {
      const handle = {};
      timers.set(handle, { delay, run: callback });
      return handle;
    });
    mm(global, 'clearTimeout', (handle: object) => {
      timers.delete(handle);
    });
    respond = async () => {
      throw new Error('unexpected HTTP request');
    };
  });

  afterEach(async () => {
    try {
      client?.close();
      serverMgr?.close();
      // Release cooldown/refresh sleeps only after their owners are closed.
      for (const timer of timers.values()) {
        timer.run();
      }
      timers.clear();
      await flush();
      assert.strictEqual(timers.size, 0, 'closed workers must not schedule another sleep');
    } finally {
      mm.restore();
    }
  });

  it('HTTP-02: remove propagates the original transport failure and retains the snapshot', async () => {
    const failure = new Error('controlled remove transport failure');
    respond = async () => {
      now += 11;
      throw failure;
    };
    createClient();
    const key = 'config/CURRENT_UNIT/default_tenant/remove-group/remove-id';
    store.set(key, 'previous content');

    await assert.rejects(client.remove('remove-id', 'remove-group'), (error) => error === failure);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].options.method, 'DELETE');
    assert.strictEqual(requests[0].options.dataAsQueryString, true);
    assert.strictEqual(requests[0].options.data.dataId, 'remove-id');
    assert.strictEqual(requests[0].options.data.group, 'remove-group');
    assert.strictEqual(store.get(key), 'previous content');
  });

  it('HTTP-02: empty address discovery emits NacosServerHostEmptyError with its unit', async () => {
    respond = async () => ({ status: 200, data: '', headers: {} });
    createClient({ endpoint: 'unit.invalid:8080' });
    // Force cold address discovery as in the baseline, without starting a refresh loop.
    serverMgr.clearServerCache();
    const errorEvent = once(serverMgr as any, 'error');

    const address = serverMgr.getCurrentServerAddr('CURRENT_UNIT');
    const [error] = await errorEvent;
    assert.strictEqual(error.name, 'NacosServerHostEmptyError');
    assert.strictEqual(error.unit, 'CURRENT_UNIT');
    assert.match(error.message, /return empty hosts/);
    assert.strictEqual(await address, undefined);
    assert.strictEqual(serverMgr.getServerInCache(), null);
    assert.strictEqual(store.size, 0);
    assert.strictEqual(requests.length, 1);
  });

  it('HTTP-02: a long-poll transport failure emits NacosLongPullingError', async () => {
    const poll = deferred<any>();
    const pollStarted = deferred<void>();
    const failure = new Error('controlled long-poll failure');
    respond = async (options) => {
      if (options.method === 'POST') {
        pollStarted.resolve();
        return poll.promise;
      }
      return { status: 200, data: 'initial value', headers: {} };
    };
    createClient();
    const deliveries: (string | null)[] = [];
    const errorEvent = once(client as any, 'error');
    const info = { dataId: 'poll-id', group: 'poll-group' };
    client.subscribe(info, (value: string | null) => deliveries.push(value));
    await pollStarted.promise;
    now += 40001;
    poll.reject(failure);

    const [error] = await errorEvent;
    assert.strictEqual(error, failure);
    assert.strictEqual(error.name, 'NacosLongPullingError');
    assert.strictEqual(error.message, 'controlled long-poll failure');
    assert.deepStrictEqual(deliveries, ['initial value']);
    assert.strictEqual(requests.length, 2);
    assert.strictEqual(requests[1].options.headers['Long-Pulling-Timeout'], '30000');
    assert([...timers.values()].some((timer) => timer.delay === 2000));
    client.unSubscribe(info);
  });

  it('HTTP-02: a listener request signs an empty config resource with the timestamp only', async () => {
    const poll = deferred<any>();
    const pollStarted = deferred<void>();
    respond = async (options) => {
      if (options.method === 'POST') {
        pollStarted.resolve();
        return poll.promise;
      }
      return { status: 200, data: 'initial value', headers: {} };
    };
    createClient({ accessKey: 'test-ak', secretKey: 'test-sk' });
    const info = { dataId: 'poll-id', group: 'poll-group' };
    client.subscribe(info, () => {
      /* response inspection only */
    });
    await pollStarted.promise;

    const listener = requests[1].options;
    assert.strictEqual(listener.headers['Spas-AccessKey'], 'test-ak');
    assert.strictEqual(listener.headers.timeStamp, String(now));
    assert.strictEqual(
      listener.headers['Spas-Signature'],
      crypto.createHmac('sha1', 'test-sk').update(String(now)).digest('base64'),
    );

    client.unSubscribe(info);
    poll.resolve({ status: 200, data: '', headers: {} });
    await flush();
  });

  it('HTTP-02: sync timeout reports dataId and group without delivering a value', async () => {
    const failure = Object.assign(new Error('controlled connection timeout'), {
      name: 'ResponseTimeoutError',
    });
    respond = async () => {
      now += 11;
      throw failure;
    };
    createClient();
    const errorEvent = once(client as any, 'error');
    let calls = 0;
    const info = { dataId: 'timeout-id', group: 'timeout-group' };
    client.subscribe(info, () => {
      calls++;
    });
    const [error] = await errorEvent;
    // Stop before the next poll settles; background poll errors are not this assertion.
    client.unSubscribe(info);
    client.on('error', () => {
      /* drained during cleanup after the sync error was asserted */
    });
    assert.strictEqual(error.name, 'NacosSyncConfigError');
    assert.strictEqual(error.dataId, info.dataId);
    assert.strictEqual(error.group, info.group);
    assert.match(error.message, /controlled connection timeout/);
    assert.strictEqual(calls, 0);
    assert.strictEqual(store.size, 0);
  });

  it('HTTP-02: getConfig maps HTTP 409 to NacosServerConflictError without a snapshot', async () => {
    respond = async () => {
      now += 11;
      return { status: 409, data: '', headers: {} };
    };
    createClient();
    await assert.rejects(client.getConfig('conflict-id', 'conflict-group'), (error: Error) => {
      assert.strictEqual(error.name, 'NacosServerConflictError');
      assert.match(error.message, /modified concurrently/);
      assert.match(error.message, /conflict-id/);
      return true;
    });
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(store.size, 0);
  });

  for (const asyncDecoder of [false, true]) {
    it(`HTTP-02: ${asyncDecoder ? 'async' : 'sync'} decodeRes receives the response, method and encoding`, async () => {
      const response = { status: 200, data: '10.0.0.1:8080', headers: {} };
      const decoded: unknown[][] = [];
      respond = async () => response;
      const decodeRes: ConfigResponseDecoder = (res, method, encoding) => {
        decoded.push([res, method, encoding]);
        const content = `customDecode${res.data}`;
        return asyncDecoder ? Promise.resolve(content) : content;
      };
      createClient({ decodeRes });
      assert.strictEqual(
        await client.getConfig('decode-id', 'decode-group'),
        'customDecode10.0.0.1:8080',
      );
      assert.deepStrictEqual(decoded, [[response, 'GET', 'utf8']]);
      assert.deepStrictEqual([...store.values()], ['customDecode10.0.0.1:8080']);
      assert.strictEqual(requests.length, 1);
    });
  }
});
