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
import * as mm from 'mm';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';
import { Host } from '../../../packages/client/src/naming/interface';

const logger = console;

interface RecordedRequest {
  type: string;
  message: any;
}

interface FakeService {
  hosts: any[];
  alreadyGrouped?: boolean;
}

function host(ip: string, clusterName: string = 'DEFAULT'): Host {
  return { ip, port: 8848, weight: 1, healthy: true, enabled: true, clusterName };
}

function hasIp(hosts: Host[], ip: string): boolean {
  return (hosts || []).some((item) => item.ip === ip);
}

async function waitUntil(check: () => boolean, timeout = 3000, interval = 10): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

class ControlledServer {
  requests: RecordedRequest[] = [];
  private services = new Map<string, FakeService>();
  private lastRefTime = 1;

  set(serviceName: string, groupName: string, hosts: any[], alreadyGrouped = false): void {
    this.services.set(`${groupName}@@${serviceName}`, { hosts, alreadyGrouped });
  }

  update(serviceName: string, groupName: string, hosts: any[]): void {
    const service = this.services.get(`${groupName}@@${serviceName}`);
    if (service) {
      service.hosts = hosts;
    } else {
      this.set(serviceName, groupName, hosts);
    }
  }

  viewOf(serviceName: string, groupName: string, cluster: string): any {
    const key = `${groupName}@@${serviceName}`;
    const service = this.services.get(key);
    const hosts = (service ? service.hosts : []).filter(
      (item) => !cluster || item.clusterName === cluster,
    );
    return {
      name: service && service.alreadyGrouped ? key : serviceName,
      groupName,
      clusters: cluster,
      cacheMillis: 60000,
      hosts,
      lastRefTime: this.lastRefTime++,
      checksum: '',
    };
  }

  respond(message: any, type: string): any {
    this.requests.push({ type, message });
    switch (type) {
      case 'InstanceRequest':
        this.set(
          message.serviceName,
          message.groupName,
          message.type === 'deregisterInstance' ? [] : [message.instance],
        );
        return { resultCode: 200 };
      case 'BatchInstanceRequest':
        this.set(message.serviceName, message.groupName, message.instances);
        return { resultCode: 200 };
      case 'ServiceQueryRequest':
      case 'SubscribeServiceRequest':
        return {
          resultCode: 200,
          serviceInfo: this.viewOf(
            message.serviceName,
            message.groupName || 'DEFAULT_GROUP',
            message.cluster || message.clusters || '',
          ),
        };
      case 'ServerCheckRequest':
        return { connectionId: 'controlled' };
      case 'ServiceListRequest':
        return { resultCode: 200, count: 0, serviceNames: [] };
      default:
        return { resultCode: 200 };
    }
  }
}

describe('test/naming/client_grpc_controlled.test.ts', () => {
  let server: ControlledServer;
  let client: NacosNamingClient;
  let connection: any;

  function push(serviceName: string, groupName: string, hosts: any[], alreadyGrouped = false): any {
    // Leave the query fixture at its previous value: a passing poll must not stand in for push delivery.
    const handler = (client as any)._transportClient.getServerPushHandler(
      'NotifySubscriberRequest',
    );
    assert(handler, 'the public client should register a push handler');
    return handler({
      serviceInfo: {
        name: alreadyGrouped ? `${groupName}@@${serviceName}` : serviceName,
        groupName,
        clusters: '',
        cacheMillis: 60000,
        hosts,
        lastRefTime: Date.now(),
        checksum: '',
      },
    });
  }

  beforeEach(async function () {
    this.timeout(10000);
    server = new ControlledServer();
    client = new NacosNamingClient({
      logger,
      serverList: '127.0.0.1:8848',
    });
    client.on('error', () => {
      /* background errors are asserted by their own tests */
    });
    connection = (client as any)._connection;
    mm(connection, 'connect', async () => {
      /* no server in this suite */
    });
    const transportClient = (client as any)._transportClient;
    mm(transportClient, 'request', async (message: any, type: string) =>
      server.respond(message, type),
    );
    mm(transportClient, 'requestWithEpoch', async (message: any, type: string) => {
      const epoch = transportClient.epoch;
      const body = await transportClient.request(message, type);
      return { body, epoch };
    });
    mm(transportClient, 'isConnected', () => true);
    await client.ready();
  });

  afterEach(async () => {
    mm.restore();
    await client.close();
  });

  it('[LC-05] closes the push handler and then the connection', async () => {
    const calls: string[] = [];
    mm((client as any)._serverProxy, 'close', async () => {
      calls.push('proxy');
    });
    const disconnect = connection.close.bind(connection);
    mm(connection, 'close', () => {
      calls.push('connection');
      disconnect();
    });
    await client.close();
    assert.deepStrictEqual(calls, ['proxy', 'connection']);
  });

  it('[NAM-01] should discover, select and pick instances with default parameters', async function () {
    this.timeout(10000);
    server.set('unit.discover', 'DEFAULT_GROUP', [host('10.0.0.1'), host('10.0.0.2', 'CLUSTER_B')]);

    const all = await client.getAllInstances('unit.discover');
    assert(
      hasIp(all, '10.0.0.1') && hasIp(all, '10.0.0.2'),
      `unexpected instances: ${JSON.stringify(all)}`,
    );

    const selected = await client.selectInstances('unit.discover');
    assert.deepStrictEqual(selected.map((item) => item.ip).sort(), ['10.0.0.1', '10.0.0.2']);

    const one = await client.selectOneHealthyInstance('unit.discover');
    assert(
      one && ['10.0.0.1', '10.0.0.2'].indexOf(one.ip) >= 0,
      `unexpected instance: ${JSON.stringify(one)}`,
    );

    const queries = server.requests.filter((request) => request.type === 'SubscribeServiceRequest');
    assert(queries.length > 0, 'the cache miss should subscribe to the server');
    assert(
      queries.every((query) => query.message.clusters === ''),
      'gRPC discovery must not filter the cluster',
    );
    assert.strictEqual(queries[0].message.serviceName, 'unit.discover');
    assert.strictEqual(queries[0].message.groupName, 'DEFAULT_GROUP');
  });

  it('[NAM-31] should include every cluster for omitted and explicit empty clusters', async function () {
    this.timeout(10000);
    server.set('unit.omitted', 'DEFAULT_GROUP', [host('10.0.1.1'), host('10.0.1.2', 'CLUSTER_B')]);
    server.set('unit.empty', 'DEFAULT_GROUP', [host('10.0.2.1'), host('10.0.2.2', 'CLUSTER_B')]);

    const omitted = await client.getAllInstances('unit.omitted');
    assert(
      hasIp(omitted, '10.0.1.1') && hasIp(omitted, '10.0.1.2'),
      `unexpected instances: ${JSON.stringify(omitted)}`,
    );

    const explicit = await client.getAllInstances('unit.empty', 'DEFAULT_GROUP', '');
    assert(
      hasIp(explicit, '10.0.2.1') && hasIp(explicit, '10.0.2.2'),
      `unexpected instances: ${JSON.stringify(explicit)}`,
    );

    const queries = server.requests.filter((request) => request.type === 'SubscribeServiceRequest');
    assert(queries.length === 2, `expected one query per service, got: ${JSON.stringify(queries)}`);
    assert(
      queries.every((query) => query.message.clusters === ''),
      'both forms must query without a cluster filter',
    );
  });

  it('[NAM-02] should deliver to a subscription created before any discovery', async function () {
    this.timeout(10000);
    server.set('unit.cold', 'DEFAULT_GROUP', [host('10.0.3.1')]);

    const deliveries: Host[][] = [];
    client.subscribe('unit.cold', (hosts) => deliveries.push(hosts));
    await waitUntil(() => deliveries.some((hosts) => hasIp(hosts, '10.0.3.1')));
  });

  it('[NAM-42] should deliver the current view to a listener added after the cache is warm', async function () {
    this.timeout(10000);
    server.set('unit.warm', 'DEFAULT_GROUP', [host('10.0.4.1')]);

    const discovered = await client.getAllInstances('unit.warm');
    assert(hasIp(discovered, '10.0.4.1'), `unexpected instances: ${JSON.stringify(discovered)}`);

    const deliveries: Host[][] = [];
    client.subscribe('unit.warm', (hosts) => deliveries.push(hosts));
    await waitUntil(() => deliveries.length > 0);
    assert(
      hasIp(deliveries[0], '10.0.4.1'),
      `unexpected delivery: ${JSON.stringify(deliveries[0])}`,
    );
  });

  it('[NAM-62] unsubscribes the last listener and restores the subscription on discovery', async function () {
    this.timeout(10000);
    server.set('unit.discovery-lifecycle', 'DEFAULT_GROUP', [host('10.0.20.1')]);
    const subscribeCalls = () =>
      server.requests.filter((request) => request.type === 'SubscribeServiceRequest');

    const discovered = await client.getAllInstances('unit.discovery-lifecycle');
    assert(hasIp(discovered, '10.0.20.1'), `unexpected instances: ${JSON.stringify(discovered)}`);
    assert.strictEqual(subscribeCalls().length, 1);
    assert.strictEqual(subscribeCalls()[0].message.subscribe, true);

    const deliveries: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      deliveries.push(hosts);
    };
    client.subscribe('unit.discovery-lifecycle', listener);
    await waitUntil(() => deliveries.length === 1);
    assert.strictEqual(
      subscribeCalls().length,
      1,
      'the listener shares the discovery subscription',
    );

    client.unSubscribe('unit.discovery-lifecycle', listener);
    await waitUntil(() => subscribeCalls().length === 2);
    assert.strictEqual(subscribeCalls()[1].message.subscribe, false);
    assert(
      hasIp(
        (client as any)._hostReactor.getServiceInfoMap['DEFAULT_GROUP@@unit.discovery-lifecycle']
          .hosts,
        '10.0.20.1',
      ),
      'unsubscribe keeps the cached view',
    );

    const restored = await client.getAllInstances('unit.discovery-lifecycle');
    assert(hasIp(restored, '10.0.20.1'));
    await waitUntil(() => subscribeCalls().length === 3);
    assert.strictEqual(subscribeCalls()[2].message.subscribe, true);

    const beforePush = deliveries.length;
    push('unit.discovery-lifecycle', 'DEFAULT_GROUP', [host('10.0.20.2')]);
    await waitUntil(() =>
      hasIp(
        (client as any)._hostReactor.getServiceInfoMap['DEFAULT_GROUP@@unit.discovery-lifecycle']
          .hosts,
        '10.0.20.2',
      ),
    );
    await waitUntil(() => subscribeCalls().length === 3);
    assert.strictEqual(
      deliveries.length,
      beforePush,
      'a removed listener is not called after the cache changes',
    );
  });

  it('[NAM-10][NAM-11][NAM-15][NAM-22] converges public registration calls to the complete desired set', async () => {
    const serviceName = 'unit.public-set';
    const first = host('10.0.21.1');
    const second = host('10.0.21.2');
    await client.registerInstance(serviceName, first);
    await client.registerInstance(serviceName, second);
    const direct = () => client.getAllInstances(serviceName, 'DEFAULT_GROUP', '', false);
    assert.deepStrictEqual((await direct()).map((item) => item.ip).sort(), [first.ip, second.ip]);
    await client.deregisterInstance(serviceName, first);
    assert.deepStrictEqual(
      (await direct()).map((item) => item.ip),
      [second.ip],
    );

    await Promise.all([
      client.registerInstance(serviceName, second),
      client.deregisterInstance(serviceName, second),
    ]);
    assert.deepStrictEqual(await direct(), []);
    const writes = server.requests.filter((request) =>
      ['InstanceRequest', 'BatchInstanceRequest'].includes(request.type),
    );
    assert.strictEqual(writes[writes.length - 1].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(writes[writes.length - 1].message.instances, []);
  });

  it('[NAM-21][NAM-50][NAM-54][NAM-55] public reconnect redo restores only the remaining instances and updates listeners', async () => {
    const serviceName = 'unit.public-recovery';
    const first = host('10.0.23.1');
    const second = host('10.0.23.2');
    await client.registerInstance(serviceName, first);
    await client.registerInstance(serviceName, second);
    const delivered: Host[][] = [];
    client.subscribe(serviceName, (hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);
    const pending: any[] = [];
    let restored = 0;
    client.on('redoPending', (info) => pending.push(info));
    client.on('redoRestored', () => {
      restored += 1;
    });

    let connected = false;
    mm((client as any)._transportClient, 'isConnected', () => connected);
    mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
      if (!connected) throw new NacosConnectionError('connection lost');
      return server.respond(message, type);
    });
    server.set(serviceName, 'DEFAULT_GROUP', []);
    connection._epoch += 1;
    connection.emit('disconnected', new NacosConnectionError('connection lost'));
    await assert.rejects(() => client.deregisterInstance(serviceName, first), /connection lost/);
    assert.deepStrictEqual(pending, [{ instances: 1, subscriptions: 1 }]);

    connected = true;
    connection._epoch += 1;
    connection.emit('connected');
    await waitUntil(() => restored === 1, 6000);
    const direct = await client.getAllInstances(serviceName, 'DEFAULT_GROUP', '', false);
    assert.deepStrictEqual(
      direct.map((item) => item.ip),
      [second.ip],
    );
    await waitUntil(() => delivered.some((hosts) => hosts.length === 1 && hasIp(hosts, second.ip)));
    assert.deepStrictEqual(
      (await client.getAllInstances(serviceName)).map((item) => item.ip),
      [second.ip],
    );
  });

  for (const outcome of ['success', 'failure']) {
    it(`[NAM-62][NAM-70] public discovery restores updates after pending unsubscribe ${outcome}`, async () => {
      const serviceName = `unit.public-renewal.${outcome}`;
      server.set(serviceName, 'DEFAULT_GROUP', [host('10.0.22.1')]);
      const removed: Host[][] = [];
      const listener = (hosts: Host[]): void => {
        removed.push(hosts);
      };
      client.subscribe(serviceName, listener);
      await waitUntil(() => removed.length === 1);

      let finish!: () => void;
      mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
        const response = server.respond(message, type);
        if (type === 'SubscribeServiceRequest' && !message.subscribe) {
          return new Promise((resolve, reject) => {
            finish = () => {
              if (outcome === 'failure') reject(new NacosConnectionError('unsubscribe rejected'));
              else resolve(response);
            };
          });
        }
        return response;
      });
      client.unSubscribe(serviceName, listener);
      await waitUntil(() => !!finish);
      const discovery = client.getAllInstances(serviceName);
      finish();
      assert.deepStrictEqual(
        (await discovery).map((item) => item.ip),
        ['10.0.22.1'],
      );
      assert.deepStrictEqual(
        server.requests
          .filter((request) => request.type === 'SubscribeServiceRequest')
          .map((request) => request.message.subscribe),
        [true, false, true],
      );

      const active: Host[][] = [];
      client.subscribe(serviceName, (hosts) => active.push(hosts));
      await waitUntil(() => active.length === 1);
      const ack = push(serviceName, 'DEFAULT_GROUP', [host('10.0.22.2')]);
      assert.strictEqual(ack.resultCode, 200);
      await waitUntil(() => active.length === 2);
      assert.deepStrictEqual(
        active[1].map((item) => item.ip),
        ['10.0.22.2'],
      );
      assert.deepStrictEqual(
        (await client.getAllInstances(serviceName)).map((item) => item.ip),
        ['10.0.22.2'],
      );
      assert.strictEqual(removed.length, 1);
    });
  }

  it('[NAM-45][NAM-66] should apply a push to the listener and the cache, then stop callbacks after unsubscribe', async function () {
    this.timeout(10000);
    server.set('unit.push', 'DEFAULT_GROUP', [host('10.0.5.1')]);

    const deliveries: Host[][] = [];
    client.subscribe('unit.push', (hosts) => deliveries.push(hosts));
    await waitUntil(() => deliveries.some((hosts) => hasIp(hosts, '10.0.5.1')));

    push('unit.push', 'DEFAULT_GROUP', [host('10.0.5.2')]);
    await waitUntil(() => deliveries.some((hosts) => hasIp(hosts, '10.0.5.2')));

    const cached = await client.getAllInstances('unit.push');
    assert(
      hasIp(cached, '10.0.5.2'),
      `the cached view should follow the push, got: ${JSON.stringify(cached)}`,
    );
    assert(
      !hasIp(cached, '10.0.5.1'),
      `the cached view should replace the old hosts, got: ${JSON.stringify(cached)}`,
    );

    client.unSubscribe('unit.push');
    const count = deliveries.length;
    push('unit.push', 'DEFAULT_GROUP', [host('10.0.5.3')]);
    assert.strictEqual(
      deliveries.length,
      count,
      'a listener removed by unSubscribe must not be called again',
    );
  });

  it('[NAM-01] should keep default and custom groups apart and not prefix an already-grouped name', async function () {
    this.timeout(10000);
    server.set('unit.grouped', 'DEFAULT_GROUP', [host('10.0.6.1')]);
    server.set('unit.grouped', 'GROUP_A', [host('10.0.6.2')]);
    server.set('unit.already', 'GROUP_B', [host('10.0.6.3')], true);

    const defaultHosts = await client.getAllInstances('unit.grouped');
    assert(
      hasIp(defaultHosts, '10.0.6.1') && !hasIp(defaultHosts, '10.0.6.2'),
      `the default group must not return the GROUP_A instance, got: ${JSON.stringify(defaultHosts)}`,
    );

    const groupAHosts = await client.getAllInstances('unit.grouped', 'GROUP_A');
    assert(
      hasIp(groupAHosts, '10.0.6.2') && !hasIp(groupAHosts, '10.0.6.1'),
      `GROUP_A must not return the default instance, got: ${JSON.stringify(groupAHosts)}`,
    );

    const alreadyGrouped = await client.getAllInstances('unit.already', 'GROUP_B');
    assert(
      hasIp(alreadyGrouped, '10.0.6.3'),
      `an already-grouped name must stay readable: ${JSON.stringify(alreadyGrouped)}`,
    );

    const alreadyQuery = server.requests.find(
      (request) =>
        request.type === 'SubscribeServiceRequest' &&
        request.message.serviceName === 'unit.already',
    );
    assert(alreadyQuery, 'the already-grouped service should still be queried');
    assert.strictEqual(
      alreadyQuery!.message.groupName,
      'GROUP_B',
      'the group must not be added twice',
    );

    const groupedDeliveries: Host[][] = [];
    client.subscribe({ serviceName: 'unit.already', groupName: 'GROUP_B' }, (hosts) =>
      groupedDeliveries.push(hosts),
    );
    await waitUntil(() => groupedDeliveries.length > 0);
    push('unit.already', 'GROUP_B', [host('10.0.6.5')], true);
    await waitUntil(() => groupedDeliveries.some((hosts) => hasIp(hosts, '10.0.6.5')));

    await client.registerInstance('unit.registered', { ip: '10.0.6.4', port: 8848 }, 'GROUP_A');
    const register = server.requests.find((request) => request.type === 'InstanceRequest');
    assert(register, 'registerInstance should reach the transport');
    assert.strictEqual(register!.message.serviceName, 'unit.registered');
    assert.strictEqual(register!.message.groupName, 'GROUP_A');
  });

  it('[AUTH-13] propagates a cold discovery 403 to the public getters', async function () {
    this.timeout(10000);
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
      if (type === 'SubscribeServiceRequest') {
        throw denied;
      }
      return server.respond(message, type);
    });

    await assert.rejects(
      () => client.getAllInstances('unit.denied'),
      (error: unknown) => error instanceof NacosAuthError && error.errorCode === 403,
    );
    await assert.rejects(
      () => client.selectInstances('unit.denied'),
      (error: unknown) => error instanceof NacosAuthError && error.errorCode === 403,
    );
  });

  it('[F5] forwards a cold subscription failure to the public error event', async function () {
    this.timeout(10000);
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
      if (type === 'SubscribeServiceRequest') {
        throw denied;
      }
      return server.respond(message, type);
    });
    const errors: Error[] = [];
    client.on('error', (error: Error) => errors.push(error));

    client.subscribe('unit.forwarded-error', () => {});
    await waitUntil(() => errors.includes(denied));
  });

  it('[F5] stops forwarding HostReactor errors after the client is closed', async () => {
    const forwarded: Error[] = [];
    client.on('error', (error: Error) => forwarded.push(error));
    // Keep a reactor-level listener so the late emit does not throw and so the
    // test proves the event still fires after close instead of being suppressed.
    const reactorErrors: Error[] = [];
    (client as any)._hostReactor.on('error', (error: Error) => reactorErrors.push(error));

    const beforeClose = new Error('before close');
    (client as any)._hostReactor.emit('error', beforeClose);
    assert(forwarded.includes(beforeClose), 'the forwarder must work before close');

    const late = new Error('late failure');
    await client.close();
    (client as any)._hostReactor.emit('error', late);

    assert(reactorErrors.includes(late), 'the late event must still have been emitted');
    assert(!forwarded.includes(late), 'a closed public client must not receive late errors');
    assert.strictEqual((client as any)._hostReactorErrorHandler, null);
  });

  it('[F5] retries an active subscription after a cold discovery failure', async function () {
    this.timeout(10000);
    const failed = new NacosConnectionError('first query failed');
    let queries = 0;
    mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
      if (type === 'SubscribeServiceRequest') {
        queries += 1;
        if (queries === 1) {
          throw failed;
        }
      }
      return server.respond(message, type);
    });
    server.set('unit.cold-retry', 'DEFAULT_GROUP', [host('10.0.8.1')]);
    const errors: Error[] = [];
    client.on('error', (error: Error) => errors.push(error));
    const delivered: Host[][] = [];
    client.subscribe('unit.cold-retry', (hosts) => delivered.push(hosts));

    await waitUntil(() => errors.includes(failed));
    assert.strictEqual(
      (client as any)._hostReactor.getServiceInfoMap['DEFAULT_GROUP@@unit.cold-retry'],
      undefined,
      'a cold failure must not invent an empty cached view',
    );

    await waitUntil(() => delivered.some((hosts) => hasIp(hosts, '10.0.8.1')), 5000);
    const queriesAfterRecovery = queries;
    const deliveriesAfterRecovery = delivered.length;

    await client.close();
    const reactor = (client as any)._hostReactor;
    assert.strictEqual(reactor._futureMap.size, 0, 'close must clear the refresh task');
    assert.strictEqual(
      reactor.eventNames().filter((name: string | symbol) => String(name).endsWith('_changed'))
        .length,
      0,
      'close must remove the subscription listener',
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));

    assert.strictEqual(queries, queriesAfterRecovery, 'a closed client must not query again');
    assert.strictEqual(
      delivered.length,
      deliveriesAfterRecovery,
      'a closed client must not deliver again',
    );
  });

  it('[F5] drops an in-flight cold fetch result after close', async function () {
    this.timeout(10000);
    let started = false;
    let queryMessage: any;
    let resolveQuery: ((value: any) => void) | undefined;
    let queries = 0;

    mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
      if (type === 'SubscribeServiceRequest') {
        queries += 1;
        queryMessage = message;
        started = true;
        return await new Promise((resolve) => {
          resolveQuery = resolve;
        });
      }
      return server.respond(message, type);
    });
    server.set('unit.close-race', 'DEFAULT_GROUP', [host('10.0.9.1')]);

    const delivered: Host[][] = [];
    const errors: Error[] = [];
    client.on('error', (error: Error) => errors.push(error));
    client.subscribe('unit.close-race', (hosts) => delivered.push(hosts));

    await waitUntil(() => started);
    await client.close();
    resolveQuery!(server.respond(queryMessage, 'SubscribeServiceRequest'));

    await new Promise((resolve) => setTimeout(resolve, 200));

    const closedReactor = (client as any)._hostReactor;
    assert.strictEqual(delivered.length, 0, 'a closed client must not deliver the late result');
    assert.strictEqual(
      closedReactor.getServiceInfoMap['DEFAULT_GROUP@@unit.close-race'],
      undefined,
      'a closed reactor must not cache the late result',
    );
    assert.strictEqual(
      closedReactor
        .eventNames()
        .filter((name: string | symbol) => String(name).endsWith('_changed')).length,
      0,
      'close must remove the subscription listener even without a cached entry',
    );
    assert.strictEqual(closedReactor._futureMap.size, 0);
    assert.strictEqual(queries, 1, 'no query may follow the close');
    assert.deepStrictEqual(errors, []);
  });

  it('[Naming 1] should notify only the listener of the pushed group', async function () {
    this.timeout(10000);
    server.set('unit.isolation', 'DEFAULT_GROUP', [host('10.0.7.1')]);
    server.set('unit.isolation', 'GROUP_A', [host('10.0.7.2')]);

    const defaultDeliveries: Host[][] = [];
    const groupADeliveries: Host[][] = [];
    client.subscribe('unit.isolation', (hosts) => defaultDeliveries.push(hosts));
    client.subscribe({ serviceName: 'unit.isolation', groupName: 'GROUP_A' }, (hosts) =>
      groupADeliveries.push(hosts),
    );
    await waitUntil(() => defaultDeliveries.length > 0 && groupADeliveries.length > 0);

    const defaultCount = defaultDeliveries.length;
    push('unit.isolation', 'GROUP_A', [host('10.0.7.3')]);
    await waitUntil(() => groupADeliveries.some((hosts) => hasIp(hosts, '10.0.7.3')));
    assert.strictEqual(
      defaultDeliveries.length,
      defaultCount,
      'a GROUP_A push must not reach the default-group listener',
    );

    const defaultHosts = await client.getAllInstances('unit.isolation');
    assert(
      hasIp(defaultHosts, '10.0.7.1'),
      `the default-group cache must stay unchanged: ${JSON.stringify(defaultHosts)}`,
    );
  });
});
