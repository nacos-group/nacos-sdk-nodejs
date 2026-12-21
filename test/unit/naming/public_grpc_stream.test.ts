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
import { NacosNamingClient } from '../../../packages/client/src/naming/client';
import { Host } from '../../../packages/client/src/naming/interface';
import {
  ControlledGrpcNetwork,
  ControlledGrpcStream,
  createPublicNamingClient,
  rawPayload,
} from '../../support/controlled_grpc_network';
import { NamingGrpcTestServer } from '../../support/naming_grpc_test_server';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const grouped = 'DEFAULT_GROUP@@unit.stream';
const plain = 'unit.stream';

function host(ip: string): Host {
  return { ip, port: 8848, weight: 1, healthy: true, enabled: true, clusterName: 'DEFAULT' };
}

async function waitUntil(check: () => boolean, timeout = 1500): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

async function flushDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
}

/** Waits until callbacks already queued through setImmediate have been dispatched. */
async function callbackDispatchBarrier(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function ackWrites(
  network: ControlledGrpcNetwork,
  stream: ControlledGrpcStream,
): Array<{ type: string; body: any }> {
  return network.decodedWrites(stream).filter((item) => item.type !== 'ConnectionSetupRequest');
}

describe('test/unit/naming/public_grpc_stream.test.ts', () => {
  let server: NamingGrpcTestServer;
  let network: ControlledGrpcNetwork;
  let client: NacosNamingClient;
  let connection: any;

  beforeEach(async () => {
    server = new NamingGrpcTestServer();
    server.set(plain, 'DEFAULT_GROUP', [host('10.0.0.1')]);
    network = new ControlledGrpcNetwork((request, target) => server.respond(request, target));
    const harness = await createPublicNamingClient(network, logger);
    client = harness.client;
    connection = harness.connection;
  });

  afterEach(async () => {
    await client.close();
  });

  function currentConnection() {
    return network.connections[network.connections.length - 1];
  }

  function push(stream: ControlledGrpcStream, requestId: string, serviceInfo: any): void {
    network.emitPushOnStream(stream, { requestId, serviceInfo });
  }

  async function subscribeAndWarm(
    listener: (hosts: Host[]) => void,
  ): Promise<ControlledGrpcStream> {
    client.subscribe({ serviceName: plain, groupName: 'DEFAULT_GROUP' }, listener);
    await waitUntil(() => {
      const cached = (client as any)._hostReactor.getServiceInfoMap[grouped];
      return !!cached && cached.hosts.length > 0;
    });
    return currentConnection().channel.stream;
  }

  for (const mode of ['missing-service', 'missing-hosts', 'null-hosts', 'invalid-hosts'] as const) {
    for (const warm of [false, true]) {
      it(`[NAM-04][NAM-30] rejects a ${warm ? 'warm' : 'cold'} direct query with ${mode}`, async () => {
        if (warm) await subscribeAndWarm(() => {});
        const reactor = (client as any)._hostReactor;
        const subscriptions = (client as any)._delegate['subscriptions'];
        const cached = reactor.getServiceInfoMap[grouped];
        const states = subscriptions.all();
        server.onRequest = (request) => {
          if (request.type !== 'ServiceQueryRequest') return;
          const serviceInfo: any = { name: plain, groupName: 'DEFAULT_GROUP' };
          if (mode === 'null-hosts') serviceInfo.hosts = null;
          if (mode === 'invalid-hosts') serviceInfo.hosts = {};
          return rawPayload('QueryServiceResponse', {
            resultCode: 200,
            ...(mode === 'missing-service' ? {} : { serviceInfo }),
          });
        };
        await assert.rejects(
          () => client.getAllInstances(plain, 'DEFAULT_GROUP', '', false),
          /no usable view/,
        );
        assert.strictEqual(reactor.getServiceInfoMap[grouped], cached);
        assert.deepStrictEqual(subscriptions.all(), states);
        assert.strictEqual(server.requests[server.requests.length - 1].type, 'ServiceQueryRequest');
      });
    }
  }

  it('[NAM-04][NAM-30] accepts an explicit empty direct query without changing a warm subscription', async () => {
    await subscribeAndWarm(() => {});
    const reactor = (client as any)._hostReactor;
    const subscriptions = (client as any)._delegate['subscriptions'];
    const cached = reactor.getServiceInfoMap[grouped];
    const state = subscriptions.get(grouped);
    server.set(plain, 'DEFAULT_GROUP', []);
    const result = await client.getAllInstances(plain, 'DEFAULT_GROUP', '', false);
    assert.deepStrictEqual(result, []);
    assert.strictEqual(reactor.getServiceInfoMap[grouped], cached);
    assert.strictEqual(subscriptions.get(grouped), state);
    assert.strictEqual(state.acceptingPushes, true);
  });

  it('[NAM-67] writes one success ACK through the public stream while a listener Promise is pending', async () => {
    let release!: () => void;
    let calls = 0;
    const stream = await subscribeAndWarm(() => {
      calls += 1;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await waitUntil(() => calls === 1);
    const streamConn = currentConnection();
    const before = ackWrites(network, stream).length;

    push(stream, 'pending-1', {
      name: plain,
      groupName: 'DEFAULT_GROUP',
      hosts: [host('10.0.0.2')],
    });

    await waitUntil(() => ackWrites(network, stream).length === before + 1);
    const acks = ackWrites(network, stream);
    assert.deepStrictEqual(acks[acks.length - 1], {
      type: 'NotifySubscriberResponse',
      body: {
        requestId: 'pending-1',
        resultCode: 200,
        errorCode: 0,
        message: 'success',
      },
    });
    assert.strictEqual(
      (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip,
      '10.0.0.2',
      'the accepted view is cached before the listener settles',
    );
    await waitUntil(() => calls === 2);

    release();
    await flushDispatch();
    assert.strictEqual(ackWrites(network, stream).length, before + 1);
    assert.strictEqual(calls, 2);
    assert.strictEqual(streamConn.channel.stream, stream);
  });

  for (const mode of ['throw', 'reject'] as const) {
    it(`[NAM-44][NAM-68] writes one ACK after a ${mode}ing listener without dropping the cache`, async () => {
      const errors: Error[] = [];
      client.on('error', (error: Error) => errors.push(error));
      let calls = 0;
      const failure = new Error(`${mode}-listener`);
      const stream = await subscribeAndWarm(() => {
        calls += 1;
        if (mode === 'throw') throw failure;
        return Promise.reject(failure);
      });
      await waitUntil(() => calls === 1);
      const before = ackWrites(network, stream).length;

      push(stream, `bad-listener-${mode}`, {
        name: plain,
        groupName: 'DEFAULT_GROUP',
        hosts: [host('10.0.0.3')],
      });
      await waitUntil(() => ackWrites(network, stream).length === before + 1);
      await waitUntil(() => calls === 2);
      await flushDispatch();

      const acks = ackWrites(network, stream);
      assert.strictEqual(acks.length, before + 1, 'one ACK per push');
      assert.strictEqual(acks[acks.length - 1].type, 'NotifySubscriberResponse');
      assert.strictEqual(acks[acks.length - 1].body.requestId, `bad-listener-${mode}`);
      assert.strictEqual(acks[acks.length - 1].body.resultCode, 200);
      assert.strictEqual(
        (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip,
        '10.0.0.3',
      );
      assert(
        errors.includes(failure),
        'the listener failure stays visible but does not change the ACK',
      );
    });
  }

  it('[NAM-69] ACKs duplicate pushes once each without redelivering the unchanged view', async () => {
    const delivered: Host[][] = [];
    const stream = await subscribeAndWarm((hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);
    const before = ackWrites(network, stream).length;
    const payload = {
      name: plain,
      groupName: 'DEFAULT_GROUP',
      hosts: [host('10.0.0.4')],
    };

    push(stream, 'dup-1', payload);
    await waitUntil(() => ackWrites(network, stream).length === before + 1);
    await waitUntil(() => delivered.length === 2);
    push(stream, 'dup-2', payload);
    await waitUntil(() => ackWrites(network, stream).length === before + 2);
    await flushDispatch();

    const acks = ackWrites(network, stream).slice(before);
    assert.deepStrictEqual(
      acks.map((item) => [item.type, item.body.requestId, item.body.resultCode]),
      [
        ['NotifySubscriberResponse', 'dup-1', 200],
        ['NotifySubscriberResponse', 'dup-2', 200],
      ],
    );
    assert.strictEqual(delivered.length, 2, 'an unchanged view is not delivered twice');
  });

  it('[NAM-69] ACKs a post-unsubscribe push but leaves the cache and removed listener untouched', async () => {
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    const stream = await subscribeAndWarm(listener);
    await waitUntil(() => delivered.length === 1);

    client.unSubscribe({ serviceName: plain, groupName: 'DEFAULT_GROUP' }, listener);
    await waitUntil(
      () => server.subscribeRequests().filter((item) => item.body.subscribe === false).length === 1,
    );
    await waitUntil(() => {
      const state = (client as any)._delegate.subscriptions.get(grouped);
      return state === undefined;
    });
    const before = ackWrites(network, stream).length;

    push(stream, 'after-unsub', {
      name: plain,
      groupName: 'DEFAULT_GROUP',
      hosts: [host('10.0.0.5')],
    });
    await waitUntil(() => ackWrites(network, stream).length === before + 1);
    await flushDispatch();

    const acks = ackWrites(network, stream);
    assert.deepStrictEqual(acks[acks.length - 1], {
      type: 'NotifySubscriberResponse',
      body: { requestId: 'after-unsub', resultCode: 200, errorCode: 0, message: 'success' },
    });
    assert.strictEqual(delivered.length, 1);
    assert.deepStrictEqual(
      (client as any)._hostReactor.getServiceInfoMap[grouped].hosts.map((item: Host) => item.ip),
      ['10.0.0.1'],
    );
  });

  it('[NAM-69] answers a malformed public push with one ErrorResponse tied to its request ID', async () => {
    const stream = await subscribeAndWarm(() => {});
    const before = ackWrites(network, stream).length;

    network.emitPushOnStream(stream, { requestId: 'malformed-1' });
    await waitUntil(() => ackWrites(network, stream).length === before + 1);
    await flushDispatch();

    const acks = ackWrites(network, stream);
    assert.strictEqual(acks.length, before + 1);
    assert.deepStrictEqual(acks[acks.length - 1], {
      type: 'ErrorResponse',
      body: {
        requestId: 'malformed-1',
        resultCode: 500,
        errorCode: 500,
        message: 'NotifySubscriberRequest could not be decoded',
      },
    });
  });

  it('[NAM-70][stream] binds pushes to the stream that received them across a reset and resubscription', async () => {
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    client.subscribe({ serviceName: plain, groupName: 'DEFAULT_GROUP' }, listener);
    await waitUntil(
      () =>
        (client as any)._hostReactor.getServiceInfoMap[grouped]?.hosts[0]?.ip === '10.0.0.1' &&
        delivered.length === 1,
    );
    const oldConnection = network.connections[0];
    const oldStream = oldConnection.channel.stream;
    const oldWritesBefore = ackWrites(network, oldStream).length;
    const originalClose = oldConnection.client.close.bind(oldConnection.client);
    let suppressClose = true;
    oldConnection.client.close = () => {
      if (!suppressClose) originalClose();
    };

    try {
      oldConnection.client.emit('disconnected', new Error('controlled reset'));
      await waitUntil(() => network.connections.length === 2 && connection.state === 'RUNNING');
      const newConnection = network.connections[1];
      const newStream = newConnection.channel.stream;

      // Keep the old transport open so its original stream stays writable, but
      // make that stream non-current on the old client by opening a newer one.
      await oldConnection.client.connect();
      const retiredCurrentStream = oldConnection.channel.stream;
      assert.notStrictEqual(retiredCurrentStream, oldStream);

      // A delayed frame on the old stream before the new subscription is confirmed.
      network.emitPushOnStream(oldStream, {
        requestId: 'old-before',
        serviceInfo: {
          name: plain,
          groupName: 'DEFAULT_GROUP',
          hosts: [host('10.0.0.6')],
        },
      });
      await waitUntil(() => ackWrites(network, oldStream).length === oldWritesBefore + 1);
      await flushDispatch();
      assert.strictEqual(
        (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip,
        '10.0.0.1',
        'a delayed old-stream frame cannot update the cache before resubscription',
      );
      assert.strictEqual(delivered.length, 1);
      assert.deepStrictEqual(
        ackWrites(network, oldStream).slice(oldWritesBefore),
        [
          {
            type: 'NotifySubscriberResponse',
            body: {
              requestId: 'old-before',
              resultCode: 200,
              errorCode: 0,
              message: 'success',
            },
          },
        ],
        'the writable old stream receives exactly one successful ACK',
      );
      assert.strictEqual(
        ackWrites(network, newStream).length,
        0,
        'an old-stream push is never acknowledged on the new stream',
      );
      assert.strictEqual(ackWrites(network, retiredCurrentStream).length, 0);

      // The new connection resubscribes and receives view B.
      server.set(plain, 'DEFAULT_GROUP', [host('10.0.0.2')]);
      (client as any)._delegate.redoService.tick();
      await waitUntil(() =>
        server.subscribeRequests(1).some((item) => item.body.subscribe === true),
      );
      await waitUntil(
        () => (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip === '10.0.0.2',
      );
      await waitUntil(() => delivered.length === 2);
      assert.deepStrictEqual(
        delivered[1].map((item) => item.ip),
        ['10.0.0.2'],
      );

      // A delayed old-stream frame after the new stream is confirmed still cannot win,
      // and its ACK still travels only to the writable old stream.
      network.emitPushOnStream(oldStream, {
        requestId: 'old-after',
        serviceInfo: {
          name: plain,
          groupName: 'DEFAULT_GROUP',
          hosts: [host('10.0.0.1')],
        },
      });
      await waitUntil(() => ackWrites(network, oldStream).length === oldWritesBefore + 2);
      await flushDispatch();
      assert.strictEqual(
        (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip,
        '10.0.0.2',
      );
      assert.strictEqual(delivered.length, 2);
      assert.deepStrictEqual(
        ackWrites(network, oldStream).slice(oldWritesBefore),
        [
          {
            type: 'NotifySubscriberResponse',
            body: {
              requestId: 'old-before',
              resultCode: 200,
              errorCode: 0,
              message: 'success',
            },
          },
          {
            type: 'NotifySubscriberResponse',
            body: {
              requestId: 'old-after',
              resultCode: 200,
              errorCode: 0,
              message: 'success',
            },
          },
        ],
        'one correct ACK per old-stream push, before and after confirmation',
      );
      assert.strictEqual(ackWrites(network, newStream).length, 0);
      assert.strictEqual(ackWrites(network, retiredCurrentStream).length, 0);

      // A subsequent push on the new stream still updates and ACKs on that stream.
      network.emitPushOnStream(newStream, {
        requestId: 'new-push',
        serviceInfo: {
          name: plain,
          groupName: 'DEFAULT_GROUP',
          hosts: [host('10.0.0.4')],
        },
      });
      await waitUntil(() => ackWrites(network, newStream).length === 1);
      await waitUntil(() =>
        delivered.some((hosts) => hosts.some((item) => item.ip === '10.0.0.4')),
      );
      assert.deepStrictEqual(ackWrites(network, newStream)[0], {
        type: 'NotifySubscriberResponse',
        body: { requestId: 'new-push', resultCode: 200, errorCode: 0, message: 'success' },
      });
      assert.strictEqual(
        (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip,
        '10.0.0.4',
      );
      assert.strictEqual(ackWrites(network, oldStream).length, oldWritesBefore + 2);
      assert.strictEqual(ackWrites(network, retiredCurrentStream).length, 0);

      // Once the old stream is no longer writable, a delayed frame writes nowhere.
      const deliveredBeforeEnd = delivered.length;
      oldStream.emit('end');
      network.emitPushOnStream(oldStream, {
        requestId: 'old-after-end',
        serviceInfo: {
          name: plain,
          groupName: 'DEFAULT_GROUP',
          hosts: [host('10.0.0.9')],
        },
      });
      await flushDispatch();
      assert.strictEqual(ackWrites(network, oldStream).length, oldWritesBefore + 2);
      assert.strictEqual(ackWrites(network, newStream).length, 1);
      assert.strictEqual(ackWrites(network, retiredCurrentStream).length, 0);
      assert.strictEqual(
        (client as any)._hostReactor.getServiceInfoMap[grouped].hosts[0].ip,
        '10.0.0.4',
      );
      assert.strictEqual(delivered.length, deliveredBeforeEnd);
    } finally {
      oldConnection.client.close = originalClose;
      suppressClose = false;
      originalClose();
    }
  });

  it('[NAM-30][view] rejects a cold discovery without usable hosts and recovers on the next call', async () => {
    let emptyResponse = true;
    server.onRequest = (request) => {
      if (
        request.type === 'SubscribeServiceRequest' &&
        request.body.subscribe === true &&
        emptyResponse
      ) {
        emptyResponse = false;
        return server.viewPayload(request.body.requestId, plain, 'DEFAULT_GROUP', [], {
          removeHosts: true,
        });
      }
      return undefined;
    };

    await assert.rejects(() => client.getAllInstances(plain), /no usable view/);
    assert.strictEqual((client as any)._hostReactor.getServiceInfoMap[grouped], undefined);
    const hosts = await client.getAllInstances(plain);
    assert.deepStrictEqual(
      hosts.map((item) => item.ip),
      ['10.0.0.1'],
    );
    assert.strictEqual(
      server.subscribeRequests().filter((item) => item.body.subscribe === true).length,
      2,
    );
  });

  for (const outcome of ['success', 'failure'] as const) {
    for (const order of ['before', 'after'] as const) {
      it(`[NAM-62][NAM-70][completion] restores discovery ${order} unsubscribe ${outcome}`, async () => {
        const delivered: Host[][] = [];
        const listener = (hosts: Host[]): void => {
          delivered.push(hosts);
        };
        const stream = await subscribeAndWarm(listener);
        await waitUntil(() => delivered.length === 1);
        assert.deepStrictEqual(
          delivered[0].map((item) => item.ip),
          ['10.0.0.1'],
        );
        let releaseUnsubscribe: (() => void) | undefined;
        server.onRequest = (request) => {
          if (
            request.type === 'SubscribeServiceRequest' &&
            request.body.subscribe === false &&
            !releaseUnsubscribe
          ) {
            return new Promise((resolve) => {
              releaseUnsubscribe = () => {
                releaseUnsubscribe = () => {};
                resolve(
                  rawPayload(
                    'SubscribeServiceResponse',
                    outcome === 'success'
                      ? { requestId: request.body.requestId, resultCode: 200 }
                      : {
                          requestId: request.body.requestId,
                          resultCode: 500,
                          errorCode: 500,
                          message: 'unsubscribe rejected',
                        },
                  ),
                );
              };
            });
          }
          return undefined;
        };

        client.unSubscribe({ serviceName: plain, groupName: 'DEFAULT_GROUP' }, listener);
        await waitUntil(() => !!releaseUnsubscribe);
        assert.strictEqual(
          ackWrites(network, stream).length,
          0,
          'warm subscription writes no push response',
        );

        if (order === 'before') {
          server.set(plain, 'DEFAULT_GROUP', [host('10.0.0.2')]);
          let settled = false;
          const discovery = client.getAllInstances(plain).then((hosts) => {
            settled = true;
            return hosts;
          });
          await callbackDispatchBarrier();
          assert.strictEqual(settled, false, 'discovery waits while removal is in flight');
          assert.deepStrictEqual(
            server.subscribeRequests().map((item) => item.body.subscribe),
            [true, false],
            'no subscribe is sent before removal completes',
          );
          releaseUnsubscribe!();
          const hosts = await discovery;
          assert.deepStrictEqual(
            hosts.map((item) => item.ip),
            ['10.0.0.2'],
          );
        } else {
          releaseUnsubscribe!();
          const delegate = (client as any)._delegate;
          if (outcome === 'success') {
            await waitUntil(() => delegate.subscriptions.get(grouped) === undefined);
          } else {
            await waitUntil(() => {
              const state = delegate.subscriptions.get(grouped);
              return (
                !!state &&
                state.wanted === false &&
                state.registered === true &&
                state.queue.pending === 0
              );
            });
          }
          server.set(plain, 'DEFAULT_GROUP', [host('10.0.0.3')]);
          const hosts = await client.getAllInstances(plain);
          assert.deepStrictEqual(
            hosts.map((item) => item.ip),
            ['10.0.0.3'],
          );
        }

        const expected = order === 'before' ? '10.0.0.2' : '10.0.0.3';
        await callbackDispatchBarrier();
        assert.deepStrictEqual(
          server.subscribeRequests().map((item) => item.body.subscribe),
          [true, false, true],
        );
        assert.deepStrictEqual(
          (client as any)._hostReactor.getServiceInfoMap[grouped].hosts.map(
            (item: Host) => item.ip,
          ),
          [expected],
        );
        assert.strictEqual(delivered.length, 1, 'the removed listener stays silent');
        const state = (client as any)._delegate.subscriptions.get(grouped);
        assert(state, 'discovery keeps the renewed subscription');
        assert.strictEqual(state.wanted, true);
        assert.strictEqual(state.registered, true);
        assert.strictEqual(state.acceptingPushes, true);
        assert.strictEqual(state.epoch, connection.epoch);
      });
    }
  }
});
