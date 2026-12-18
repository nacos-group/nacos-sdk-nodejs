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
import { HostReactor } from '../../../packages/client/src/naming/host_reactor';
import { NamingSubscriptionManager } from '../../../packages/client/src/naming/subscription_manager';
import { GrpcNamingProxy } from '../../../packages/client/src/naming/grpc_proxy';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';
import { Host } from '../../../packages/client/src/naming/interface';
import { ControlledNamingTransport } from '../../support/naming_controlled_transport';

const serviceName = 'DEFAULT_GROUP@@unit.denied';
const plainName = 'unit.denied';
const first: Host = {
  ip: '10.0.0.1',
  port: 8848,
  weight: 1,
  healthy: true,
  enabled: true,
  clusterName: 'DEFAULT',
};

const logger = { info() {}, debug() {}, warn() {}, error() {} };

function subscribeResponse(name: string, hosts: Host[]): any {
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

describe('test/unit/naming/host_reactor_grpc_errors.test.ts', () => {
  let transport: ControlledNamingTransport;
  let reactor: HostReactor;
  let manager: NamingSubscriptionManager;
  let errors: Error[];

  beforeEach(() => {
    errors = [];
    transport = new ControlledNamingTransport();
    let created: HostReactor | undefined;
    manager = new NamingSubscriptionManager({
      transport,
      namespace: 'public',
      logger,
      onView: (view, name, epoch) => {
        created!.acceptView(
          Object.assign({}, view as object, {
            name: (view as any)?.name || name,
          }),
          { source: 'subscribe', epoch },
        );
      },
      onError: (error) => errors.push(error as Error),
    });
    reactor = new HostReactor({
      logger,
      transport: 'grpc',
      serverProxy: new GrpcNamingProxy({ transportClient: transport, logger }),
      subscriptionManager: manager,
    });
    created = reactor;
    reactor.on('error', (error: Error) => errors.push(error));
  });

  afterEach(async () => {
    manager.close();
    transport.close();
    await reactor.close();
  });

  it('[NAM-05] rejects a cold discovery failure with nothing cached', async () => {
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });

    const pending = reactor.getServiceInfo(serviceName, '');
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'SubscribeServiceRequest');
    transport.fail(0, denied);

    await assert.rejects(
      () => pending,
      (error: unknown) => error === denied && error instanceof NacosAuthError,
    );
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
    assert(errors.includes(denied), 'the failure should also reach the error event');
  });

  it('[F2] shares one cold fetch and replays its failure to three concurrent callers', async () => {
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });

    const settled = Promise.allSettled([
      reactor.getServiceInfo(serviceName, ''),
      reactor.getServiceInfo(serviceName, ''),
      reactor.getServiceInfo(serviceName, ''),
    ]);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests.length, 1, 'concurrent cold reads share one request');

    transport.fail(0, denied);
    const results = await settled;
    assert.strictEqual(results.length, 3);
    for (const result of results) {
      assert.strictEqual(result.status, 'rejected');
      assert.strictEqual((result as PromiseRejectedResult).reason, denied);
    }
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
  });

  it('[NAM-06] serves the cached view while the connection is down', async () => {
    reactor.acceptView({ name: serviceName, hosts: [first] });
    transport.disconnect();

    const info = await reactor.getServiceInfo(serviceName, '');
    assert.deepStrictEqual(info!.hosts, [first]);
    assert.strictEqual(transport.requests.length, 0, 'no request is possible while disconnected');
    assert(
      errors.some((error) => error instanceof NacosConnectionError),
      'the failed subscription attempt reaches the error event',
    );
  });

  it('routes a cold subscription failure to the error event instead of rejecting unhandled', async () => {
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    const delivered: Host[][] = [];

    reactor.subscribe({ serviceName, clusters: '' }, (hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    transport.fail(0, denied);
    await waitUntil(() => errors.includes(denied));

    assert.deepStrictEqual(delivered, []);
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
  });

  it('[NAM-42] delivers the first subscribe view, including an empty one', async () => {
    const delivered: Host[][] = [];
    reactor.subscribe({ serviceName, clusters: '' }, (hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, subscribeResponse(plainName, []));
    await waitUntil(() => delivered.length === 1);

    assert.deepStrictEqual(delivered[0], []);
    assert.strictEqual(
      reactor.getServiceInfoMap['DEFAULT_GROUP@@unit.denied'].hosts.length,
      0,
      'an empty view is cached',
    );
  });

  it('[NAM-30] ignores a view without hosts', () => {
    reactor.acceptView({ name: serviceName, hosts: [] });
    reactor.acceptView({ name: serviceName } as any);
    assert.strictEqual(reactor.getServiceInfoMap['DEFAULT_GROUP@@unit.denied'].hosts.length, 0);
  });

  it('[NAM-31] filters listeners locally and only notifies on their own change', async () => {
    const delivered: Host[][] = [];
    reactor.subscribe({ serviceName, clusters: 'B' }, (hosts) => delivered.push(hosts));

    reactor.acceptView({ name: serviceName, hosts: [first] });
    await waitUntil(() => delivered.length === 1);
    assert.deepStrictEqual(delivered[0], []);

    reactor.acceptView({ name: serviceName, hosts: [first] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(delivered.length, 1, 'an unchanged filtered view is not delivered');

    const second: Host = { ...first, ip: '10.0.0.2', clusterName: 'B' };
    reactor.acceptView({ name: serviceName, hosts: [first, second] });
    await waitUntil(() => delivered.length === 2);
    assert.deepStrictEqual(delivered[1], [second]);
  });

  it('[NAM-04][NAM-65] queries directly without writing the cache or subscribing', async () => {
    const pending = reactor.getServiceInfoDirectlyFromServer(serviceName, '');
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'ServiceQueryRequest');
    assert.strictEqual(transport.requests[0].message.cluster, '');
    assert.strictEqual(transport.requests[0].message.clusters, undefined);

    transport.respond(0, subscribeResponse(plainName, [first]));
    const info = await pending;
    assert.deepStrictEqual(info!.hosts, [first]);
    assert.deepStrictEqual(reactor.getServiceInfoMap, {}, 'subscribe:false must not cache');
    assert.strictEqual(manager.get(serviceName), undefined, 'no subscription is created');
  });

  it('[NAM-32] does not poll after a gRPC subscribe response', async () => {
    const delivered: Host[][] = [];
    reactor.subscribe({ serviceName, clusters: '' }, (hosts) => delivered.push(hosts));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, subscribeResponse(plainName, [first]));
    await waitUntil(() => delivered.length === 1);

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(transport.requests.length, 1, 'gRPC has no background polling');
    assert.strictEqual((reactor as any)._futureMap.size, 0);
  });
});
