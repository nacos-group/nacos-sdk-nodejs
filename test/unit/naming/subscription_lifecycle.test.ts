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

  it('[NAM-70] retains remote confirmation through failed renewal and retries final cleanup', async () => {
    const first = (): void => {};
    const second = (): void => {};
    subscribe(first);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delegate['subscriptions'].get(grouped)!.acceptingPushes);

    unsubscribe(first);
    await waitUntil(() => transport.requests.length === 2);
    subscribe(second);
    transport.respond(1, { resultCode: 500, message: 'removal rejected' });
    await waitUntil(() => transport.requests.length === 3);
    transport.respond(2, { resultCode: 500, message: 'renewal rejected' });
    await waitUntil(() => errors.length === 1);
    unsubscribe(second);
    await waitUntil(() => transport.requests.length === 4);
    transport.respond(3, { resultCode: 500, message: 'cleanup rejected' });
    const state = delegate['subscriptions'].get(grouped)!;
    await waitUntil(() => state.queue.pending === 0);

    assert.strictEqual(state.wanted, false);
    assert.strictEqual(state.registered, true, 'failed calls cannot erase the live subscription');
    assert.strictEqual(state.acceptingPushes, false);
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 5);
    assert.deepStrictEqual(
      transport.requests.map((request) => request.message.subscribe),
      [true, false, true, false, false],
    );
    transport.respond(4, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);
  });

  it('[NAM-70] redoes an unconfirmed listener generation despite a warm view and live subscription', async () => {
    const first = (): void => {};
    const second = (): void => {};
    subscribe(first);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delegate['subscriptions'].get(grouped)!.acceptingPushes);
    unsubscribe(first);
    await waitUntil(() => transport.requests.length === 2);
    subscribe(second);
    transport.respond(1, { resultCode: 500, message: 'removal rejected' });
    await waitUntil(() => transport.requests.length === 3);
    transport.respond(2, { resultCode: 500, message: 'renewal rejected' });
    await waitUntil(() => errors.length === 1);
    const state = delegate['subscriptions'].get(grouped)!;
    await waitUntil(() => state.queue.pending === 0);

    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.hasView, true);
    assert.strictEqual(state.acceptingPushes, false);
    assert.strictEqual(delegate['subscriptions'].acceptsPush(grouped, transport.epoch), false);
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 4);
    assert.strictEqual(transport.requests[3].message.subscribe, true);
    transport.respond(3, view(plain, [host('10.0.0.2')]));
    await waitUntil(() => state.acceptingPushes && !state.redoQueued);
    assert.strictEqual(delegate['subscriptions'].acceptsPush(grouped, transport.epoch), true);
    assert.strictEqual(delegate.host.getServiceInfoMap[grouped].hosts[0].ip, '10.0.0.2');
  });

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

  it('[NAM-46] reports one error for a failed background redo and recovers next pass', async () => {
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delegate['subscriptions'].get(grouped)!.acceptingPushes);
    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    const failure = new NacosServerError('redo subscribe failed', {
      resultCode: 500,
      errorCode: 500,
    });
    transport.fail(1, failure);
    await waitUntil(() => errors.includes(failure));
    await settle();

    assert.strictEqual(
      errors.filter((item) => item === failure).length,
      1,
      'one error event per failed redo',
    );
    const state = delegate['subscriptions'].get(grouped)!;
    await waitUntil(() => state.queue.pending === 0);
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    await waitUntil(() => state.acceptingPushes && !state.redoQueued);
    assert.deepStrictEqual(errors, [failure], 'recovery emits no extra error');
    assert.strictEqual(delivered[delivered.length - 1][0].ip, '10.0.0.2');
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

  it('[NAM-62][NAM-70] redo retains the queue during a cold subscribe cancellation', async () => {
    const first: Host[][] = [];
    const firstListener = (hosts: Host[]): void => {
      first.push(hosts);
    };
    subscribe(firstListener);
    await waitUntil(() => transport.requests.length === 1);
    const state = delegate['subscriptions'].get(grouped)!;

    unsubscribe(firstListener);
    delegate.redoService.tick();
    await settle();
    assert.strictEqual(
      delegate['subscriptions'].get(grouped),
      state,
      'redo must retain the state while subscribe and unsubscribe are pending',
    );

    const discovery = delegate.host.getServiceInfo(grouped);
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'discovery waits on the original queue');
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);
    transport.respond(1, ok());
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    assert.deepStrictEqual(
      (await discovery)!.hosts.map((item) => item.ip),
      ['10.0.0.2'],
    );
    assert.strictEqual(delegate['subscriptions'].get(grouped), state);

    const second: Host[][] = [];
    subscribe((hosts) => second.push(hosts));
    await waitUntil(() => second.length === 1);
    const ack = transport.push({
      requestId: 'cold-cancellation',
      serviceInfo: view(plain, [host('10.0.0.3')]).serviceInfo,
    });
    assert.strictEqual(ack.resultCode, 200);
    await waitUntil(() => second.length === 2);
    assert.deepStrictEqual(
      second[1].map((item) => item.ip),
      ['10.0.0.3'],
    );
    assert.strictEqual(first.length, 0, 'the removed listener never receives the stale response');
    assert.strictEqual(transport.requests.length, 3);
  });

  it('[NAM-62][NAM-70] discovery renews intent while a confirmed unsubscribe is pending', async () => {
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
    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.registered, true, 'the live connection confirmation is retained');
    assert.strictEqual(state.acceptingPushes, false);
    let completed = false;
    const discovery = delegate.host.getServiceInfo(grouped).then((info) => {
      completed = true;
      return info;
    });
    await settle();
    assert.strictEqual(completed, false, 'discovery must wait for a fresh subscription');
    assert.strictEqual(transport.requests.length, 2, 'the fresh subscription waits for removal');

    transport.fail(1, new NacosServerError('unsubscribe rejected', { resultCode: 500 }));
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    assert.deepStrictEqual(
      (await discovery)!.hosts.map((item) => item.ip),
      ['10.0.0.2'],
    );
    assert.strictEqual(delegate['subscriptions'].get(grouped), state);
    assert.strictEqual(state.acceptingPushes, true);

    const second: Host[][] = [];
    subscribe((hosts) => second.push(hosts));
    await waitUntil(() => second.length === 1);
    const ack = transport.push({
      requestId: 'discovery-renewal',
      serviceInfo: view(plain, [host('10.0.0.3')]).serviceInfo,
    });
    assert.strictEqual(ack.resultCode, 200);
    await waitUntil(() => second.length === 2);
    assert.deepStrictEqual(
      second[1].map((item) => item.ip),
      ['10.0.0.3'],
    );
    assert.strictEqual(first.length, 1, 'the removed listener stays removed');
    assert.strictEqual(transport.requests.length, 3);
  });

  it('[NAM-70] an obsolete redo state cannot unsubscribe a newer subscription', async () => {
    const first = (): void => {};
    subscribe(first);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => delegate['subscriptions'].get(grouped)!.registered);
    const obsolete = delegate['subscriptions'].get(grouped)!;
    unsubscribe(first);
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

    const second: Host[][] = [];
    subscribe((hosts) => second.push(hosts));
    await waitUntil(() => transport.requests.length === 3);
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    await waitUntil(() => second.length === 1);
    const current = delegate['subscriptions'].get(grouped)!;
    const staleRemoval = delegate['subscriptions'].unsubscribeNow(obsolete);
    await settle();
    assert.strictEqual(transport.requests.length, 3, 'obsolete removal sends no transport request');
    await staleRemoval;
    assert.strictEqual(delegate['subscriptions'].get(grouped), current);
    assert.strictEqual(current.registered, true);
  });

  it('[NAM-43][NAM-64] removing a shared callback for B preserves its A entry', async () => {
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    subscribe(listener, 'A');
    subscribe(listener, 'B');
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1', 'A'), host('10.0.0.2', 'B')]));
    await waitUntil(() => delivered.length === 2);

    unsubscribe(listener, 'B');
    assert.strictEqual(delegate['subscriptions'].get(grouped)!.listenerCount, 1);
    transport.push({
      requestId: 'shared-cluster-listener',
      serviceInfo: view(plain, [host('10.0.0.3', 'A'), host('10.0.0.4', 'B')]).serviceInfo,
    });
    await waitUntil(() => delivered.length === 3);
    assert.deepStrictEqual(
      delivered[2].map((item) => item.ip),
      ['10.0.0.3'],
    );
    assert.strictEqual(transport.requests.length, 1, 'A keeps the server subscription');
  });

  it('[NAM-43][NAM-64] listener-less removal for B preserves every A entry', async () => {
    const clusterA: Host[][] = [];
    const clusterB: Host[][] = [];
    subscribe((hosts) => clusterA.push(hosts), 'A');
    subscribe((hosts) => clusterB.push(hosts), 'B');
    subscribe((hosts) => clusterB.push(hosts), 'B');
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1', 'A'), host('10.0.0.2', 'B')]));
    await waitUntil(() => clusterA.length === 1 && clusterB.length === 2);

    delegate.host.unSubscribe({ serviceName: grouped, clusters: 'B' });
    assert.strictEqual(
      delegate['subscriptions'].get(grouped)!.listenerCount,
      1,
      'only the two B entries leave the listener count',
    );
    transport.push({
      requestId: 'cluster-only-removal',
      serviceInfo: view(plain, [host('10.0.0.3', 'A'), host('10.0.0.4', 'B')]).serviceInfo,
    });
    await waitUntil(() => clusterA.length === 2);
    assert.deepStrictEqual(
      clusterA[1].map((item) => item.ip),
      ['10.0.0.3'],
    );
    assert.strictEqual(clusterB.length, 2, 'removed B entries receive no push');
    assert.strictEqual(transport.requests.length, 1, 'A keeps the server subscription');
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

  it('[NAM-70] retains cleanup when an in-flight subscribe is cancelled and removal keeps failing', async () => {
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    subscribe(listener);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].message.subscribe, true);

    unsubscribe(listener);
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'the cancel waits behind the subscribe');
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);

    const state = delegate['subscriptions'].get(grouped)!;
    assert(state, 'the confirmed remote subscription stays recorded for cleanup');
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.wanted, false);
    assert.strictEqual(state.acceptingPushes, false);
    assert.strictEqual(delivered.length, 0, 'the cancelled listener is not notified');

    transport.fail(1, new NacosServerError('unsubscribe rejected', { resultCode: 500 }));
    await settle();
    assert.strictEqual(delegate['subscriptions'].get(grouped), state);
    assert.strictEqual(state.registered, true);

    for (let pass = 0; pass < 2; pass += 1) {
      delegate.redoService.tick();
      await waitUntil(() => transport.requests.length === 3 + pass);
      assert.strictEqual(transport.requests[2 + pass].message.subscribe, false);
      transport.respond(2 + pass, {
        resultCode: 500,
        errorCode: 500,
        message: `redo removal rejected ${pass + 1}`,
      });
      await settle();
      assert.strictEqual(
        delegate['subscriptions'].get(grouped),
        state,
        'a failed redo pass keeps the cleanup record',
      );
      assert.strictEqual(state.registered, true);
      assert.strictEqual(state.wanted, false);
      assert.strictEqual(delivered.length, 0, 'redo does not revive the removed listener');
    }

    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 5);
    assert.strictEqual(transport.requests[4].message.subscribe, false);
    transport.respond(4, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

    delegate.redoService.tick();
    delegate.redoService.tick();
    await settle();
    assert.strictEqual(transport.requests.length, 5, 'a successful cleanup is not duplicated');
    assert.strictEqual(delivered.length, 0);
    assert.deepStrictEqual(delegate['subscriptions'].all(), []);
  });

  it('[NAM-70] cancels a subscribe queued before dispatch and cleans it up once', async () => {
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    subscribe(listener);
    unsubscribe(listener);
    assert.strictEqual(transport.requests.length, 0, 'no request is dispatched in the same turn');

    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].message.subscribe, true);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);
    const state = delegate['subscriptions'].get(grouped)!;
    assert(state);
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.wanted, false);

    transport.respond(1, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);
    await settle();
    assert.strictEqual(delivered.length, 0, 'the cancelled listener stays silent');
    assert.strictEqual(transport.requests.length, 2);
  });

  it('[NAM-70] keeps an obsolete response from a replacement listener queued before dispatch', async () => {
    const first: Host[][] = [];
    const second: Host[][] = [];
    const firstListener = (hosts: Host[]): void => {
      first.push(hosts);
    };
    subscribe(firstListener);
    unsubscribe(firstListener);
    subscribe((hosts) => second.push(hosts));

    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].message.subscribe, true);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, false);
    transport.respond(1, ok());
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.subscribe, true);
    await settle();

    assert.strictEqual(first.length, 0);
    assert.strictEqual(
      second.length,
      0,
      'the obsolete subscribe view is not delivered to the replacement listener',
    );
    transport.respond(2, view(plain, [host('10.0.0.2')]));
    await waitUntil(() => second.some((hosts) => hosts.some((item) => item.ip === '10.0.0.2')));
    assert.deepStrictEqual(
      second.map((hosts) => hosts.map((item) => item.ip)),
      [['10.0.0.2']],
    );
    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.wanted, true);
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.acceptingPushes, true);
    assert.strictEqual(state.listenerCount, 1);
    assert.strictEqual(first.length, 0);
  });

  for (const [label, fields] of [
    ['absent', {}],
    ['null', { hosts: null }],
    ['non-array', { hosts: {} }],
  ] as const) {
    it(`[NAM-30][NAM-70] refetches a cold subscription response with ${label} hosts`, async () => {
      const firstRead = delegate.host.getServiceInfo(grouped);
      await waitUntil(() => transport.requests.length === 1);
      transport.respond(0, {
        resultCode: 200,
        serviceInfo: {
          name: plain,
          groupName: 'DEFAULT_GROUP',
          clusters: '',
          cacheMillis: 60000,
          lastRefTime: 1,
          ...fields,
        },
      });
      await assert.rejects(() => firstRead, /no usable view/);
      assert.strictEqual(
        delegate.host.getServiceInfoMap[grouped],
        undefined,
        'a response without usable hosts does not create a cache entry',
      );
      const state = delegate['subscriptions'].get(grouped)!;
      assert(state);
      assert.strictEqual(state.registered, true);
      assert.strictEqual(state.wanted, true);
      assert.strictEqual(state.hasView, false);

      const secondRead = delegate.host.getServiceInfo(grouped);
      await waitUntil(() => transport.requests.length === 2);
      assert.strictEqual(transport.requests[1].message.subscribe, true);
      transport.respond(1, view(plain, [host('10.0.0.2')]));
      const info = await secondRead;
      assert.deepStrictEqual(
        info!.hosts.map((item) => item.ip),
        ['10.0.0.2'],
      );
      assert.strictEqual(state.hasView, true);
      assert.strictEqual(state.registered, true);
      assert.deepStrictEqual(
        (delegate.host.getServiceInfoMap[grouped] as any).hosts.map((item: Host) => item.ip),
        ['10.0.0.2'],
      );
      assert.strictEqual(transport.requests.length, 2);
    });
  }

  it('[NAM-30][NAM-70] retries a cold subscription without a usable view during redo', async () => {
    const delivered: Host[][] = [];
    delegate.host.subscribe({ serviceName: grouped, clusters: '' }, (hosts) =>
      delivered.push(hosts),
    );
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, {
      resultCode: 200,
      serviceInfo: {
        name: plain,
        groupName: 'DEFAULT_GROUP',
        clusters: '',
        cacheMillis: 60000,
        lastRefTime: 1,
      },
    });
    await settle();
    assert.strictEqual(delivered.length, 0);
    assert.strictEqual(delegate.host.getServiceInfoMap[grouped], undefined);
    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.hasView, false);

    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, true);
    transport.respond(1, view(plain, [host('10.0.0.3')]));
    await waitUntil(() => delivered.some((hosts) => hosts.some((item) => item.ip === '10.0.0.3')));
    assert.strictEqual(state.hasView, true);
    assert.strictEqual(transport.requests.length, 2);
  });

  it('[NAM-30][NAM-70] keeps a warm cache when a resubscription response has no usable hosts', async () => {
    const first = delegate.host.getServiceInfo(grouped);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, [host('10.0.0.1')]));
    await first;
    const delivered: Host[][] = [];
    delegate.host.subscribe({ serviceName: grouped, clusters: '' }, (hosts) =>
      delivered.push(hosts),
    );
    await waitUntil(() => delivered.length === 1);

    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.subscribe, true);
    transport.respond(1, {
      resultCode: 200,
      serviceInfo: {
        name: plain,
        groupName: 'DEFAULT_GROUP',
        clusters: '',
        cacheMillis: 60000,
        lastRefTime: 2,
      },
    });
    const state = delegate['subscriptions'].get(grouped)!;
    await waitUntil(() => state.registered === true);
    await settle();
    assert.deepStrictEqual(
      delegate.host.getServiceInfoMap[grouped].hosts.map((item) => item.ip),
      ['10.0.0.1'],
      'the warm cache survives a response without usable hosts',
    );
    assert.strictEqual(delivered.length, 1);
    assert.strictEqual(state.hasView, true);

    delegate.redoService.tick();
    await settle();
    assert.strictEqual(transport.requests.length, 2, 'the warm cache needs no extra refetch');
  });

  it('[NAM-30][NAM-70] treats an explicit empty hosts list as a valid cold view', async () => {
    const delivered: Host[][] = [];
    delegate.host.subscribe({ serviceName: grouped, clusters: '' }, (hosts) =>
      delivered.push(hosts),
    );
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, view(plain, []));
    await waitUntil(() => delivered.length === 1);
    assert.deepStrictEqual(delivered[0], []);
    assert.deepStrictEqual(delegate.host.getServiceInfoMap[grouped].hosts, []);
    const state = delegate['subscriptions'].get(grouped)!;
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.hasView, true);

    const info = await delegate.host.getServiceInfo(grouped);
    assert.deepStrictEqual(info!.hosts, []);
    delegate.redoService.tick();
    await settle();
    assert.strictEqual(transport.requests.length, 1, 'an explicit empty view is not refetched');
  });
});
