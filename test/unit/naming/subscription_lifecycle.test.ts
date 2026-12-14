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
import { NamingClientProxyDelegate } from '../../../packages/client/src/naming/register_proxy_delegate';
import { GrpcNamingProxy } from '../../../packages/client/src/naming/grpc_proxy';
import { Instance } from '../../../packages/client/src/naming/instance';
import { Host } from '../../../packages/client/src/naming/interface';
import { NacosServerError } from '../../../packages/client/src/common/errors';
import { ControlledNamingTransport } from '../../support/naming_controlled_transport';

const logger = { info() {}, debug() {}, warn() {}, error() {} };
const grouped = 'DEFAULT_GROUP@@unit.sub';
const plain = 'unit.sub';

function host(ip: string, clusterName = 'DEFAULT'): Host {
  return { ip, port: 8848, weight: 1, healthy: true, enabled: true, clusterName };
}

function ok(): any {
  return { resultCode: 200 };
}

function view(name: string, hosts: Host[]): any {
  return {
    resultCode: 200,
    serviceInfo: {
      name,
      groupName: 'DEFAULT_GROUP',
      clusters: '',
      hosts,
      cacheMillis: 60000,
      lastRefTime: 1,
    },
  };
}

async function waitUntil(check: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('test/unit/naming/subscription_lifecycle.test.ts', () => {
  let transport: ControlledNamingTransport;
  let delegate: NamingClientProxyDelegate;
  let errors: Error[];

  beforeEach(() => {
    transport = new ControlledNamingTransport();
    errors = [];
    delegate = new NamingClientProxyDelegate({
      namespace: 'public',
      logger,
      grpcProxy: new GrpcNamingProxy({ transportClient: transport, logger }),
      httpProxy: {
        registerService: async () => 'ok',
        deregisterService: async () => 'ok',
        ready: async () => {},
        _close: async () => {},
      } as any,
      transport,
      redoIntervalMs: 100000,
      onError: (error) => errors.push(error as Error),
    });
    delegate.start();
  });

  afterEach(async () => {
    await delegate.close();
    transport.close();
  });

  function subscribe(listener: (hosts: Host[]) => void, clusters = ''): void {
    delegate.host.subscribe({ serviceName: grouped, clusters }, listener);
  }

  function unsubscribe(listener: (hosts: Host[]) => void, clusters = ''): void {
    delegate.host.unSubscribe({ serviceName: grouped, clusters }, listener);
  }

  it('[NAM-40] shares one server subscription between two listeners', async () => {
    const first: Host[][] = [];
    const second: Host[][] = [];
    subscribe((hosts) => first.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'SubscribeServiceRequest');
    assert.strictEqual(transport.requests[0].message.subscribe, true);
    assert.strictEqual(transport.requests[0].message.clusters, '');

    subscribe((hosts) => second.push(hosts));
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'a second listener reuses the subscription');
    assert.strictEqual(delegate['subscriptions'].get(grouped)!.listenerCount, 2);

    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => first.length === 1 && second.length === 1);
  });

  it('[NAM-41] sends one unsubscribe for the last listener and keeps the cache', async () => {
    const first = (): void => {};
    const second = (): void => {};
    subscribe(first);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    subscribe(second);
    await settle();

    unsubscribe(first);
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'one listener remains subscribed');

    unsubscribe(second);
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'SubscribeServiceRequest');
    assert.strictEqual(transport.requests[1].message.subscribe, false);
    assert.strictEqual(transport.requests[1].message.serviceName, plain);
    transport.respond(1, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

    const cached = delegate.host.getServiceInfoMap[grouped];
    assert(cached && cached.hosts.length === 1, 'unsubscribe keeps the cached view');
  });

  it('[NAM-43][NAM-45][NAM-64] filters each listener and keeps the remaining one subscribed', async () => {
    const defaultListener: Host[][] = [];
    const clusterB: Host[][] = [];
    const first = (hosts: Host[]): void => {
      defaultListener.push(hosts);
    };
    const second = (hosts: Host[]): void => {
      clusterB.push(hosts);
    };
    subscribe(first);
    subscribe(second, 'B');
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1'), host('10.0.0.2', 'B')]));
    await waitUntil(() => defaultListener.length === 1 && clusterB.length === 1);
    assert.deepStrictEqual(
      clusterB[0].map((item) => item.ip),
      ['10.0.0.2'],
    );

    unsubscribe(first);
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'the other listener keeps the subscription');

    const defaultCount = defaultListener.length;
    delegate.host.acceptView({
      name: grouped,
      hosts: [host('10.0.0.3'), host('10.0.0.4', 'B')],
    });
    await waitUntil(() => clusterB.some((hosts) => hosts.some((item) => item.ip === '10.0.0.4')));
    assert.strictEqual(defaultListener.length, defaultCount, 'a removed listener is not called');
    assert.strictEqual(transport.requests.length, 1, 'one listener still means one subscription');
  });

  it('[NAM-45] stops delivering after close', async () => {
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delivered.length === 1);

    await delegate.close();
    delegate.host.acceptView({ name: plain, hosts: [host('10.0.0.2')] });
    await settle();
    assert.strictEqual(delivered.length, 1, 'a closed client does not deliver');
  });

  it('[NAM-46] emits a subscription failure and the redo service retries it', async () => {
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    const failure = new NacosServerError('subscribe denied', { resultCode: 500, errorCode: 403 });
    transport.fail(0, failure);
    await waitUntil(() => errors.includes(failure));

    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.wanted, true);
    assert.strictEqual(state.registered, false);

    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, true);
    transport.respond(1, view(plain, [host('10.0.0.9')]));
    await waitUntil(() => delivered.some((hosts) => hosts.some((item) => item.ip === '10.0.0.9')));
  });

  it('[NAM-62] keeps the cache through unsubscribe and restores the subscription on discovery', async () => {
    const first: Host[][] = [];
    const discovery = () => delegate.host.getServiceInfo(grouped);
    const info = discovery();
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    assert((await info)!.hosts.length === 1);

    const listener = (hosts: Host[]): void => {
      first.push(hosts);
    };
    subscribe(listener);
    await waitUntil(() => first.length === 1);
    assert.strictEqual(
      transport.requests.length,
      1,
      'a listener shares the discovery subscription',
    );

    unsubscribe(listener);
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);
    transport.respond(1, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

    const secondFetch = discovery();
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    await secondFetch;
    assert.deepStrictEqual(
      delegate.host.getServiceInfoMap[grouped].hosts.map((item) => item.ip),
      ['10.0.0.2'],
    );
    assert.deepStrictEqual(
      first.map((hosts) => hosts.map((item) => item.ip)),
      [['10.0.0.1']],
      'the removed listener is not called again',
    );
  });

  it('[NAM-63] returns a cached view when resubscription fails and rejects without a cache', async () => {
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delivered.length === 1);

    transport.disconnect();
    transport.connect();
    const cachedRead = delegate.host.getServiceInfo(grouped);
    await waitUntil(() => transport.requests.length === 2);
    transport.fail(1, new NacosServerError('resubscribe denied', { resultCode: 500 }));
    const cached = await cachedRead;
    assert.deepStrictEqual(
      cached!.hosts.map((item) => item.ip),
      ['10.0.0.1'],
    );

    const otherGrouped = 'DEFAULT_GROUP@@unit.sub.cold';
    const coldRead = delegate.host.getServiceInfo(otherGrouped);
    await waitUntil(() => transport.requests.length === 3);
    transport.fail(2, new NacosServerError('cold resubscribe denied', { resultCode: 500 }));
    await assert.rejects(() => coldRead, /cold resubscribe denied/);

    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 5);
    const groupedRetry = transport.requests.findIndex(
      (request, index) =>
        index >= 3 &&
        request.type === 'SubscribeServiceRequest' &&
        request.message.serviceName === plain &&
        !request.settled,
    );
    const coldRetry = transport.requests.findIndex(
      (request, index) =>
        index >= 3 &&
        request.type === 'SubscribeServiceRequest' &&
        request.message.serviceName === 'unit.sub.cold' &&
        !request.settled,
    );
    assert(groupedRetry >= 0 && coldRetry >= 0, 'both wanted subscriptions are retried');
    transport.respond(groupedRetry, view(plain, [host('10.0.0.3')]));
    transport.respond(coldRetry, view('unit.sub.cold', [host('10.0.0.4')]));
    await waitUntil(() => delivered.some((hosts) => hosts.some((item) => item.ip === '10.0.0.3')));
    await waitUntil(() => delegate.host.getServiceInfoMap[otherGrouped] !== undefined);
    const recoveredCold = await delegate.host.getServiceInfo(otherGrouped);
    assert.deepStrictEqual(
      recoveredCold!.hosts.map((item) => item.ip),
      ['10.0.0.4'],
    );
  });

  it('[N-1] concurrent listeners with the same generation share one subscribe', async () => {
    const first: Host[][] = [];
    const second: Host[][] = [];
    subscribe((hosts) => first.push(hosts));
    subscribe((hosts) => second.push(hosts));
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'one subscribe for the shared generation');
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => first.length === 1 && second.length === 1);
    assert.strictEqual(delegate['subscriptions'].get(grouped)!.listenerCount, 2);
  });

  it('[N-1] a resubscribe after an in-flight subscribe sends a fresh subscribe', async () => {
    const first: Host[][] = [];
    const firstListener = (hosts: Host[]): void => {
      first.push(hosts);
    };
    subscribe(firstListener);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].message.subscribe, true);

    unsubscribe(firstListener);
    const second: Host[][] = [];
    subscribe((hosts) => second.push(hosts));
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'the first subscribe is still in flight');

    // The stale response is discarded, then the queued unsubscribe and a fresh
    // subscribe go out without waiting for the redo timer.
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);
    transport.respond(1, ok());
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));

    const state = delegate['subscriptions'].get(grouped)!;
    await waitUntil(() => state.registered);
    assert.strictEqual(state.wanted, true);
    assert.strictEqual(state.listenerCount, 1);
    assert.strictEqual(first.length, 0, 'the removed listener is not called');
    await waitUntil(() => second.some((hosts) => hosts.some((item) => item.ip === '10.0.0.2')));
  });

  it('[NAM-70] a failed unsubscribe cannot clear a newer resubscription', async () => {
    const first: Host[][] = [];
    const firstListener = (hosts: Host[]): void => {
      first.push(hosts);
    };
    subscribe(firstListener);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => first.length === 1);

    unsubscribe(firstListener);
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);

    const second: Host[][] = [];
    subscribe((hosts) => second.push(hosts));
    await settle();
    assert.strictEqual(transport.requests.length, 2, 'the new subscribe waits for the old removal');

    transport.fail(1, new NacosServerError('unsubscribe rejected', { resultCode: 500 }));
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    await waitUntil(() => second.some((hosts) => hosts.some((item) => item.ip === '10.0.0.2')));

    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.wanted, true);
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.listenerCount, 1);
    assert.strictEqual(first.length, 1, 'the removed listener is not called');
  });

  it('[NAM-70] does not recreate a removed listener after reconnect', async () => {
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    subscribe(listener);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delivered.length === 1);

    unsubscribe(listener);
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await settle();
    assert.strictEqual(transport.requests.length, 2, 'no subscription returns after reconnect');
    assert.strictEqual(delivered.length, 1);
  });

  it('[NAM-70] a late successful unsubscribe cannot clear a newer resubscription', async () => {
    const first: Host[][] = [];
    const firstListener = (hosts: Host[]): void => {
      first.push(hosts);
    };
    subscribe(firstListener);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => first.length === 1);

    unsubscribe(firstListener);
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);

    const second: Host[][] = [];
    subscribe((hosts) => second.push(hosts));
    await settle();
    assert.strictEqual(transport.requests.length, 2, 'the new subscribe waits for the old removal');

    // The old removal succeeds after the newer subscription intent exists.
    transport.respond(1, ok());
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    await waitUntil(() => second.some((hosts) => hosts.some((item) => item.ip === '10.0.0.2')));

    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.wanted, true);
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.epoch, transport.epoch);
    assert.strictEqual(first.length, 1, 'the removed listener is not called');
  });

  it('[NAM-70] close during dispatch does not start another callback or unsubscribe', async () => {
    let release!: () => void;
    let started = 0;
    const listener = (): Promise<void> => {
      started += 1;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    subscribe(listener);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => started === 1);

    await delegate.close();
    release();
    await settle();
    assert.strictEqual(started, 1, 'the running callback is not repeated');
    assert.strictEqual(transport.requests.length, 1, 'close sends no unsubscribe');
    assert.strictEqual(delegate['subscriptions'].get(grouped), undefined);
  });

  it('[M4] a subscription failure after close is not reported', async () => {
    subscribe(() => {});
    await waitUntil(() => transport.requests.length === 1);

    await delegate.close();
    transport.fail(0, new NacosServerError('late failure'));
    await settle();
    assert.deepStrictEqual(errors, []);
  });

  it('[NAM-70] does not interrupt a listener that is already running', async () => {
    let release!: () => void;
    let started = false;
    const listener = (): Promise<void> => {
      started = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    subscribe(listener);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => started);

    unsubscribe(listener);
    await waitUntil(() => transport.requests.length === 2);
    release();
    transport.respond(1, ok());
    await settle();
    assert.strictEqual(delegate['subscriptions'].get(grouped), undefined);
  });
});
