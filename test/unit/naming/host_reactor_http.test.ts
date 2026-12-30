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
import * as mm from 'mm';
import { once } from 'events';
import { HostReactor } from '../../../packages/client/src/naming/host_reactor';
import { Host } from '../../../packages/client/src/naming/interface';
import { NacosConnectionError } from '../../../packages/client/src/common/errors';

const serviceName = 'DEFAULT_GROUP@@controlled.http.service';
const clusters = 'NODEJS';
const key = `${serviceName}@@${clusters}`;
const first = { ip: '10.0.0.1', port: 8080, enabled: true, healthy: true, weight: 1 };
const second = { ...first, ip: '10.0.0.2' };

function view(hosts: unknown, lastRefTime = 1): string {
  return JSON.stringify({ name: serviceName, clusters, hosts, lastRefTime, cacheMillis: 60000 });
}

function identities(hosts: Host[]): string[] {
  return hosts.map((host) => `${host.ip}:${host.port}`).sort();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface FakeTimerHandle {
  unrefed: boolean;
  unref(): void;
}

function outcome<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
}

// HTTP keeps last-nonempty cache protection; these are not gRPC acceptance rules.
// This internal suite supplements HTTP-01, whose full integration layer remains Partial.
describe('HTTP-01: controlled legacy HostReactor behavior', () => {
  let reactor: HostReactor;
  let query: (...args: any[]) => Promise<string>;
  let requests: any[][];
  let errors: Error[];
  let timers: Map<FakeTimerHandle, { delay: number; run: () => void }>;
  const logger = { info() {}, debug() {}, warn() {}, error() {} };

  beforeEach(async () => {
    requests = [];
    errors = [];
    timers = new Map();
    mm(global, 'setTimeout', (callback: () => void, delay: number) => {
      const handle: FakeTimerHandle = {
        unrefed: false,
        unref() {
          this.unrefed = true;
        },
      };
      timers.set(handle, { delay, run: callback });
      return handle;
    });
    mm(global, 'clearTimeout', (handle: FakeTimerHandle) => {
      timers.delete(handle);
    });
    query = async () => {
      throw new Error('unexpected query');
    };
    reactor = new HostReactor({
      logger,
      pushReceiver: false,
      serverProxy: {
        ready: async () => {},
        queryList: (...args: any[]) => {
          requests.push(args);
          return query(...args);
        },
      },
    });
    reactor.on('error', (error: Error) => errors.push(error));
    await reactor.ready();
  });

  afterEach(async () => {
    try {
      await reactor.close();
      assert.strictEqual(timers.size, 0, 'close must clear refresh and cold-cache wait timers');
      assert.deepStrictEqual(reactor.getServiceInfoMap, {});
      assert.strictEqual(reactor.listenerCount(`${key}_changed`), 0);
    } finally {
      mm.restore();
    }
  });

  it('HTTP-01: hosts:null preserves the cached service and does not notify listeners', () => {
    const cached = reactor.processServiceJSON(view([first]));
    const deliveries: Host[][] = [];
    reactor.on(`${key}_changed`, (hosts: Host[]) => deliveries.push(hosts));

    assert.strictEqual(reactor.processServiceJSON(view(null, 2)), cached);
    assert.strictEqual(reactor.getServiceInfoMap[key], cached);
    assert.deepStrictEqual(identities(reactor.getServiceInfoMap[key].hosts), ['10.0.0.1:8080']);
    assert.deepStrictEqual(deliveries, []);
    assert.deepStrictEqual(errors, []);
  });

  it('HTTP-01: an empty host list retains the deliberate last-nonempty HTTP cache', () => {
    const cached = reactor.processServiceJSON(view([first]));
    const deliveries: Host[][] = [];
    reactor.on(`${key}_changed`, (hosts: Host[]) => deliveries.push(hosts));
    assert.strictEqual(reactor.processServiceJSON(view([], 2)), cached);
    assert.strictEqual(reactor.getServiceInfoMap[key], cached);
    assert.deepStrictEqual(deliveries, []);
  });

  it('HTTP-01: a new service identity creates its own cache entry', () => {
    const cached = reactor.processServiceJSON(view([first]));
    const otherName = 'DEFAULT_GROUP@@other.http.service';
    const otherKey = `${otherName}@@${clusters}`;
    const deliveries: Host[][] = [];
    reactor.on(`${otherKey}_changed`, (hosts: Host[]) => deliveries.push(hosts));
    reactor.processServiceJSON(
      JSON.stringify({
        name: otherName,
        clusters,
        hosts: [second],
        lastRefTime: 2,
      }),
    );
    assert.strictEqual(reactor.getServiceInfoMap[key], cached);
    assert.deepStrictEqual(identities(reactor.getServiceInfoMap[otherKey].hosts), [
      '10.0.0.2:8080',
    ]);
    assert.deepStrictEqual(deliveries.map(identities), [['10.0.0.2:8080']]);
  });

  it('HTTP-01: an unchanged host list does not emit another callback', () => {
    const deliveries: Host[][] = [];
    reactor.on(`${key}_changed`, (hosts: Host[]) => deliveries.push(hosts));
    reactor.processServiceJSON(view([first]));
    reactor.processServiceJSON(view([{ ...first }], 2));
    assert.deepStrictEqual(deliveries.map(identities), [['10.0.0.1:8080']]);
    assert.strictEqual(reactor.getServiceInfoMap[key].lastRefTime, 2);
  });

  it('HTTP-01: an enabled change on the same IP and port updates cache and callback', () => {
    const deliveries: Host[][] = [];
    reactor.on(`${key}_changed`, (hosts: Host[]) => deliveries.push(hosts));
    reactor.processServiceJSON(view([first]));
    reactor.processServiceJSON(view([{ ...first, enabled: false }], 2));
    assert.deepStrictEqual(deliveries.map(identities), [['10.0.0.1:8080'], ['10.0.0.1:8080']]);
    assert.deepStrictEqual(
      deliveries.map((hosts) => hosts[0].enabled),
      [true, false],
    );
    assert.strictEqual(reactor.getServiceInfoMap[key].hosts[0].enabled, false);
    assert.strictEqual(reactor.getServiceInfoMap[key].hosts.length, 1);
  });

  for (const reverseAwait of [false, true]) {
    it(`HTTP-01: concurrent cold-cache reads share one query (${reverseAwait ? 'second' : 'first'} awaited first)`, async () => {
      const response = deferred<string>();
      query = () => response.promise;
      const deliveries: Host[][] = [];
      reactor.on(`${key}_changed`, (hosts: Host[]) => deliveries.push(hosts));
      let settled = 0;
      const firstRead = reactor.getServiceInfo(serviceName, clusters).then((value) => {
        settled++;
        return value;
      });
      const secondRead = reactor.getServiceInfo(serviceName, clusters).then((value) => {
        settled++;
        return value;
      });
      await Promise.resolve();
      assert.strictEqual(settled, 0, 'neither caller may receive the cold placeholder');
      assert.deepStrictEqual(requests, [[serviceName, clusters, 0, false]]);
      assert([...timers.values()].some((timer) => timer.delay === 30000));

      response.resolve(view([first, second]));
      const results = await Promise.all(
        reverseAwait ? [secondRead, firstRead] : [firstRead, secondRead],
      );
      assert.strictEqual(results[0], results[1]);
      assert.strictEqual(results[0], reactor.getServiceInfoMap[key]);
      assert.deepStrictEqual(identities(results[0]!.hosts), ['10.0.0.1:8080', '10.0.0.2:8080']);
      assert.deepStrictEqual(deliveries.map(identities), [['10.0.0.1:8080', '10.0.0.2:8080']]);
      assert.strictEqual(settled, 2);
      assert.deepStrictEqual(
        [...timers.values()].map((timer) => timer.delay),
        [1000],
      );
      assert.deepStrictEqual(errors, []);
    });
  }

  it('[F3] HTTP-01: a cold query failure reports through error and resolves an empty view', async () => {
    const failure = new Error('controlled cold failure');
    query = async () => {
      throw failure;
    };
    const errorEvent = once(reactor as any, 'error');

    const info = await reactor.getServiceInfo(serviceName, clusters);
    const [error] = await errorEvent;

    assert.strictEqual(error, failure);
    assert.match(
      error.message,
      /failed to update serviceName: DEFAULT_GROUP@@controlled.http.service/,
    );
    assert.deepStrictEqual(info!.hosts, []);
    assert.strictEqual(reactor.getServiceInfoMap[key], info);
    assert.deepStrictEqual(requests, [[serviceName, clusters, 0, false]]);
  });

  for (const method of ['updateServiceNow', 'refreshOnly'] as const) {
    it(`HTTP-01: ${method} propagates query failure through error with service diagnostics`, async () => {
      const cached = reactor.processServiceJSON(view([first]));
      const failure = new Error(`controlled ${method} failure`);
      query = async () => {
        throw failure;
      };
      const errorEvent = once(reactor as any, 'error');
      // Legacy HTTP reports through error and resolves the method; it does not reject it.
      await reactor[method](serviceName, clusters);
      const [error] = await errorEvent;
      assert.strictEqual(error, failure);
      assert.match(
        error.message,
        /failed to update serviceName: DEFAULT_GROUP@@controlled.http.service/,
      );
      assert.match(error.message, new RegExp(`controlled ${method} failure`));
      assert.deepStrictEqual(errors, [failure]);
      assert.strictEqual(reactor.getServiceInfoMap[key], cached);
      assert.deepStrictEqual(requests, [[serviceName, clusters, 0, false]]);
      assert.strictEqual(timers.size, 0);
    });
  }

  it('HTTP-01: cold subscription receives nonempty two-to-one payloads and identities', async () => {
    const response = deferred<string>();
    query = () => response.promise;
    const deliveries: Host[][] = [];
    const info = { serviceName, clusters };
    const listener = (hosts: Host[]) => deliveries.push(hosts);
    reactor.subscribe(info, listener);
    assert.deepStrictEqual(deliveries, []);
    response.resolve(view([first, second]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    reactor.processServiceJSON(view([second], 2));
    assert.deepStrictEqual(deliveries.map(identities), [
      ['10.0.0.1:8080', '10.0.0.2:8080'],
      ['10.0.0.2:8080'],
    ]);
    assert.deepStrictEqual(identities(reactor.getServiceInfoMap[key].hosts), ['10.0.0.2:8080']);
    reactor.unSubscribe(info, listener);
    reactor.processServiceJSON(view([first], 3));
    assert.strictEqual(deliveries.length, 2);
    assert.strictEqual(reactor.listenerCount(`${key}_changed`), 0);
  });

  it('LC-07: unrefs the cold-wait and HTTP polling timers', async () => {
    const response = deferred<string>();
    query = () => response.promise;
    const firstRead = reactor.getServiceInfo(serviceName, clusters);
    const secondRead = reactor.getServiceInfo(serviceName, clusters);

    assert([...timers.values()].some((timer) => timer.delay === 30000));
    assert(
      [...timers.keys()].every((handle) => handle.unrefed),
      'cold-wait timer must be unrefed',
    );

    response.resolve(view([first]));
    await Promise.all([firstRead, secondRead]);
    assert.deepStrictEqual(
      [...timers.values()].map((timer) => timer.delay),
      [1000],
    );
    assert(
      [...timers.keys()].every((handle) => handle.unrefed),
      'HTTP refresh timer must be unrefed',
    );
  });

  it('LC-06: close during an in-flight cold read rejects waiters and clears timers', async () => {
    const response = deferred<string>();
    query = () => response.promise;
    const firstRead = outcome(reactor.getServiceInfo(serviceName, clusters));
    const secondRead = outcome(reactor.getServiceInfo(serviceName, clusters));

    assert.deepStrictEqual(requests, [[serviceName, clusters, 0, false]]);
    assert([...timers.values()].some((timer) => timer.delay === 30000));

    await reactor.close();
    const [first, second] = await Promise.all([firstRead, secondRead]);
    assert(first.error instanceof NacosConnectionError);
    assert(second.error instanceof NacosConnectionError);
    assert.strictEqual(timers.size, 0);

    response.resolve(view([first]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
    assert.strictEqual(timers.size, 0);
    assert.deepStrictEqual(errors, []);
  });

  it('LC-06: close rejects an in-flight direct HTTP query', async () => {
    const response = deferred<string>();
    query = () => response.promise;
    const directRead = outcome(reactor.getServiceInfoDirectlyFromServer(serviceName, clusters));
    await Promise.resolve();

    await reactor.close();
    const result = await directRead;
    assert(result.error instanceof NacosConnectionError);
    response.resolve(view([first]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
    assert.deepStrictEqual(errors, []);
  });

  it('LC-06: after close, HTTP discovery and subscription reject or no-op', async () => {
    await reactor.close();
    const deliveries: Host[][] = [];
    const info = { serviceName, clusters };
    const listener = (hosts: Host[]) => deliveries.push(hosts);

    reactor.subscribe(info, listener);
    await assert.rejects(() => reactor.getServiceInfo(serviceName, clusters), NacosConnectionError);
    await assert.rejects(
      () => reactor.getServiceInfoDirectlyFromServer(serviceName, clusters),
      NacosConnectionError,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(deliveries, []);
    assert.strictEqual(reactor.listenerCount(`${key}_changed`), 0);
  });

  it('LC-06: close cancels a pending cached HTTP listener delivery', async () => {
    reactor.processServiceJSON(view([first]));
    const deliveries: Host[][] = [];
    reactor.subscribe({ serviceName, clusters }, (hosts: Host[]) => deliveries.push(hosts));
    await reactor.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(deliveries, []);
  });

  it('HTTP-01: negative control catches suppressed later callbacks despite an updated cache', () => {
    const deliveries: Host[][] = [];
    reactor.on(`${key}_changed`, (hosts: Host[]) => {
      if (deliveries.length === 0) {
        deliveries.push(hosts);
      }
      // Deliberately suppress later deliveries: cache-only assertions would still pass.
    });
    reactor.processServiceJSON(view([first, second]));
    reactor.processServiceJSON(view([second], 2));
    assert.deepStrictEqual(identities(reactor.getServiceInfoMap[key].hosts), ['10.0.0.2:8080']);
    assert.throws(() => {
      assert.deepStrictEqual(
        identities(deliveries[deliveries.length - 1]),
        ['10.0.0.2:8080'],
        'HTTP naming callback must deliver the remaining instance',
      );
    }, /HTTP naming callback must deliver the remaining instance/);
  });
});
