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
import { NamingProxy } from '../../../packages/client/src/naming/proxy';
import { Host } from '../../../packages/client/src/naming/interface';
import { NacosConnectionError } from '../../../packages/client/src/common/errors';
import { Payload } from '../../../packages/client/src/remote/payload_codec';
import {
  ControlledGrpcNetwork,
  createPublicNamingClient,
  rawPayload,
} from '../../support/controlled_grpc_network';
import { NamingGrpcTestServer } from '../../support/naming_grpc_test_server';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const plain = 'unit.close';
const persistent = { ip: '10.0.0.8', port: 8848, ephemeral: false };
const ephemeral = { ip: '10.0.0.9', port: 8848 };

async function delay(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(5);
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listenerSnapshot(emitter: any): Record<string, number> {
  const snapshot: Record<string, number> = {};
  for (const name of emitter.eventNames()) {
    snapshot[String(name)] = emitter.listenerCount(name);
  }
  return snapshot;
}

function grpcRequestCount(network: ControlledGrpcNetwork): number {
  return network.connections.reduce((sum, item) => sum + item.channel.requests.length, 0);
}

/** Holds the cleanup chain open so shutdown dispatch timing is deterministic. */
function holdDelegateCleanup(current: NacosNamingClient): { release: () => void } {
  const delegate = (current as any)._delegate;
  const proxy = delegate.proxy;
  const original = proxy.close.bind(proxy);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  proxy.close = async () => {
    await gate;
    return original();
  };
  return { release };
}

describe('test/unit/naming/public_close.test.ts', () => {
  let server: NamingGrpcTestServer;
  let network: ControlledGrpcNetwork;
  let client: NacosNamingClient | null;
  let connection: any;
  let httpRequests: Array<{ url: string; options: any }>;

  beforeEach(async () => {
    server = new NamingGrpcTestServer();
    httpRequests = [];
    const httpclient = {
      request: async (url: string, options?: any) => {
        httpRequests.push({ url, options });
        return { status: 200, data: '' };
      },
    };
    network = new ControlledGrpcNetwork((request, target) => server.respond(request, target));
    const harness = await createPublicNamingClient(network, logger, { httpclient });
    client = harness.client;
    connection = harness.connection;
  });

  afterEach(async () => {
    if (client) {
      const current = client;
      client = null;
      await current.close();
    }
  });

  async function assertClosedClient(
    current: NacosNamingClient,
    expectedHttpProxy: any,
  ): Promise<void> {
    const delegate = (current as any)._delegate;
    assert.strictEqual(delegate.httpProxy, expectedHttpProxy, 'the HTTP proxy state is unchanged');

    const httpBefore = httpRequests.length;
    const grpcBefore = grpcRequestCount(network);
    const serverBefore = server.requests.length;
    const connectionsBefore = network.connections.length;
    const listenersBefore = listenerSnapshot(connection);
    const delivered: Host[][] = [];

    await assert.rejects(() => current.registerInstance(plain, persistent), /client is closed/);
    await assert.rejects(() => current.deregisterInstance(plain, persistent), /client is closed/);
    await assert.rejects(() => current.registerInstance(plain, ephemeral), /client is closed/);
    await assert.rejects(() => current.deregisterInstance(plain, ephemeral), /client is closed/);
    await assert.rejects(
      () => current.batchRegisterInstance(plain, [ephemeral]),
      /client is closed/,
    );
    await assert.rejects(
      () => current.batchDeregisterInstance(plain, [ephemeral]),
      /client is closed/,
    );
    await assert.rejects(() => current.getAllInstances(plain), /client is closed/);
    await assert.rejects(
      () => current.getAllInstances(plain, 'DEFAULT_GROUP', '', false),
      /client is closed/,
    );
    await assert.rejects(
      () => current.getServerStatus(),
      (error: unknown) =>
        error instanceof NacosConnectionError && /client is closed/.test(error.message),
    );
    current.subscribe({ serviceName: plain, groupName: 'DEFAULT_GROUP' }, (hosts) => {
      delivered.push(hosts);
    });
    await delay();

    assert.deepStrictEqual(delivered, [], 'a post-close subscribe delivers nothing');
    assert.strictEqual(httpRequests.length, httpBefore, 'no HTTP request after close');
    assert.strictEqual(grpcRequestCount(network), grpcBefore, 'no gRPC request after close');
    assert.strictEqual(server.requests.length, serverBefore, 'no server request after close');
    assert.strictEqual(network.connections.length, connectionsBefore, 'no new connection');
    assert.strictEqual(delegate.httpProxy, expectedHttpProxy, 'no new HTTP proxy after close');
    assert.deepStrictEqual(delegate['registry'].all(), [], 'no instance record after close');
    assert.deepStrictEqual(
      delegate['subscriptions'].all(),
      [],
      'no subscription record after close',
    );
    assert.strictEqual(
      ((delegate.host as any)._grpcListeners as Map<string, unknown>).size,
      0,
      'no listener record after close',
    );
    assert.strictEqual((delegate.redoService as any).timer, null, 'no redo timer after close');
    assert.strictEqual((connection as any).healthTimer, null, 'no health timer after close');
    assert.strictEqual((connection as any).reconnectTimer, null, 'no reconnect timer after close');
    assert.deepStrictEqual(
      listenerSnapshot(connection),
      listenersBefore,
      'no connection listener is added after close',
    );
    assert.strictEqual(connection.listenerCount('connected'), 0);
    assert.strictEqual(connection.listenerCount('disconnected'), 0);
  }

  it('[LC-06] rejects public operations after close with an existing HTTP proxy', async () => {
    const current = client!;
    const delegate = (current as any)._delegate;
    await current.registerInstance(plain, persistent);
    assert.strictEqual(httpRequests.length, 1, 'persistent registration used the HTTP fallback');
    const httpProxy = delegate.httpProxy;
    assert(httpProxy, 'the HTTP proxy exists before close');
    assert.notStrictEqual((delegate.redoService as any).timer, null);

    await current.close();
    client = null;
    await assertClosedClient(current, httpProxy);
  });

  it('[LC-06] cancels HTTP fallback while asynchronous credentials resolve', async () => {
    await client!.close();
    client = null;
    const credentials = { accessKeyId: 'test-ak', accessKeySecret: 'test-sk' };
    const entered = deferred<void>();
    const release = deferred<void>();
    let block = false;
    let credentialCalls = 0;
    const harness = await createPublicNamingClient(network, logger, {
      aliyunCredentialsProvider: async () => {
        credentialCalls++;
        if (block) {
          entered.resolve();
          await release.promise;
        }
        return credentials;
      },
      httpclient: {
        request: async (url: string, options: any) => {
          httpRequests.push({ url, options });
          return { status: 200, data: 'ok' };
        },
      },
    });
    client = harness.client;
    connection = harness.connection;
    const current = client;
    assert(credentialCalls > 0, 'startup credentials resolved successfully');
    await current.registerInstance(plain, persistent);
    const proxy = (current as any)._delegate.httpProxy;
    assert(proxy instanceof NamingProxy, 'the fallback uses the real HTTP proxy');
    assert.strictEqual(httpRequests.length, 1);
    assert.strictEqual(httpRequests[0].options.data.ak, 'test-ak');
    assert(httpRequests[0].options.data.signature);

    block = true;
    const pending = current.registerInstance(plain, persistent).then(
      () => null,
      (error: unknown) => error,
    );
    await entered.promise;
    assert.strictEqual(httpRequests.length, 1, 'credentials block before the send');
    await current.close();
    client = null;
    release.resolve();
    const error = await pending;

    assert.strictEqual(httpRequests.length, 1, 'no HTTP request after awaited close');
    assert(error instanceof Error);
    assert.match(error.message, /client is closed/);
  });

  for (const failure of ['connection failure', 'HTTP 500']) {
    it(`[LC-06] cancels next-server HTTP fallback retry after ${failure} and close`, async () => {
      await client!.close();
      client = null;
      const entered = deferred<void>();
      const response = deferred<{ status: number; data: string }>();
      const harness = await createPublicNamingClient(network, logger, {
        serverList: ['127.0.0.1:8848', '127.0.0.2:8848'],
        httpclient: {
          request: async (url: string, options: any) => {
            httpRequests.push({ url, options });
            if (httpRequests.length === 1) {
              entered.resolve();
              return await response.promise;
            }
            return { status: 200, data: 'ok' };
          },
        },
      });
      client = harness.client;
      connection = harness.connection;
      const pending = client.registerInstance(plain, persistent).then(
        () => null,
        (error: unknown) => error,
      );
      await entered.promise;
      assert((client as any)._delegate.httpProxy instanceof NamingProxy);
      await client.close();
      client = null;
      if (failure === 'connection failure') {
        response.reject(new Error('connection lost'));
      } else {
        response.resolve({ status: 500, data: 'server failed' });
      }
      const error = await pending;

      assert.strictEqual(httpRequests.length, 1, 'the next server is not contacted after close');
      assert(error instanceof Error);
      assert.match(error.message, /client is closed/);
    });
  }

  for (const action of ['register', 'deregister'] as const) {
    it(`[LC-06] blocks the persistent gRPC ${action} retry once close starts`, async () => {
      const current = client!;
      const connection = (current as any)._connection;
      connection.connectionAbilities = { supportPersistentInstanceByGrpc: true };
      const serviceName = `unit.close.grpc.${action}`;
      const instance = { ip: '10.0.0.21', port: 8848, ephemeral: false };
      let armed = false;
      let enteredResolve!: () => void;
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      let pendingRequestId = '';
      let failFirstResolve!: () => void;
      const firstResponse = new Promise<Payload>((resolve) => {
        failFirstResolve = () =>
          resolve(
            rawPayload('ErrorResponse', {
              requestId: pendingRequestId,
              resultCode: 500,
              errorCode: 500,
              message: 'injected protocol failure',
            }),
          );
      });
      server.onRequest = (request) => {
        if (request.type !== 'PersistentInstanceRequest') return undefined;
        const body = request.body;
        if (armed) {
          armed = false;
          pendingRequestId = body.requestId;
          enteredResolve();
          return firstResponse;
        }
        if (body.type === 'registerInstance') {
          server.set(body.serviceName, body.groupName, [body.instance]);
        } else if (body.type === 'deregisterInstance') {
          server.set(body.serviceName, body.groupName, []);
        }
        return undefined;
      };
      const attempts = () =>
        server.requests.filter(
          (request) =>
            request.type === 'PersistentInstanceRequest' &&
            request.body.type ===
              (action === 'register' ? 'registerInstance' : 'deregisterInstance') &&
            request.body.serviceName === serviceName,
        ).length;

      if (action === 'deregister') {
        await current.registerInstance(serviceName, instance);
        assert.deepStrictEqual(
          server.hostsFor(serviceName, 'DEFAULT_GROUP').map((host) => host.ip),
          [instance.ip],
        );
      }
      armed = true;
      const pending = (
        action === 'register'
          ? current.registerInstance(serviceName, instance)
          : current.deregisterInstance(serviceName, instance)
      ).then(
        () => null,
        (error: unknown) => error,
      );
      await entered;
      assert.strictEqual(attempts(), 1, 'the first attempt reached the channel');

      // Release the protocol failure, then start closing before the retry can run.
      const hold = holdDelegateCleanup(current);
      failFirstResolve();
      const closing = current.close();
      client = null;
      const error = await pending;
      hold.release();
      await closing;

      assert(error instanceof NacosConnectionError);
      assert.strictEqual(attempts(), 1, 'the retry never reached the channel');

      const observer = await createPublicNamingClient(network, logger, {
        httpclient: { request: async () => ({ status: 200, data: '' }) },
      });
      try {
        const hosts = await observer.client.getAllInstances(
          serviceName,
          'DEFAULT_GROUP',
          '',
          false,
        );
        const expected = action === 'register' ? [] : [instance.ip];
        assert.deepStrictEqual(
          hosts.map((host) => host.ip),
          expected,
          'server state matches the failed operation',
        );
      } finally {
        await observer.client.close();
      }
    });
  }

  for (const action of ['register', 'deregister'] as const) {
    for (const order of ['credentials-then-close', 'close-then-credentials'] as const) {
      it(`[LC-06] blocks a pending HTTP ${action} send when ${order}`, async () => {
        await client!.close();
        client = null;
        let block = false;
        let enteredResolve!: () => void;
        const entered = new Promise<void>((resolve) => {
          enteredResolve = resolve;
        });
        let releaseResolve!: () => void;
        const released = new Promise<void>((resolve) => {
          releaseResolve = resolve;
        });
        const harness = await createPublicNamingClient(network, logger, {
          aliyunCredentialsProvider: async () => {
            if (block) {
              block = false;
              enteredResolve();
              await released;
            }
            return { accessKeyId: 'test-ak', accessKeySecret: 'test-sk' };
          },
          httpclient: {
            request: async (url: string, options: any) => {
              httpRequests.push({ url, options });
              return { status: 200, data: 'ok' };
            },
          },
        });
        client = harness.client;
        connection = harness.connection;
        const current = client;
        await current.registerInstance(plain, persistent);
        assert.strictEqual(httpRequests.length, 1, 'warm request sent');
        assert((current as any)._delegate.httpProxy instanceof NamingProxy);
        block = true;
        const pending = (
          action === 'register'
            ? current.registerInstance(plain, persistent)
            : current.deregisterInstance(plain, persistent)
        ).then(
          () => null,
          (error: unknown) => error,
        );
        await entered;
        assert.strictEqual(httpRequests.length, 1, 'credentials gate blocked the first send');
        const hold = holdDelegateCleanup(current);
        let closing: Promise<void>;
        if (order === 'credentials-then-close') {
          releaseResolve();
          closing = current.close();
          client = null;
        } else {
          closing = current.close();
          client = null;
          releaseResolve();
        }
        const error = await pending;
        hold.release();
        assert(error instanceof Error);
        assert.match(error.message, /client is closed/);
        assert.strictEqual(httpRequests.length, 1, 'no HTTP request after close starts');
        await closing;
      });
    }
  }

  for (const failure of ['connection failure', 'HTTP 500'] as const) {
    for (const order of ['credentials-then-close', 'close-then-credentials'] as const) {
      it(`[LC-06] blocks the next-server HTTP retry after ${failure} when ${order}`, async () => {
        await client!.close();
        client = null;
        let block = false;
        let enteredResolve!: () => void;
        const entered = new Promise<void>((resolve) => {
          enteredResolve = resolve;
        });
        let releaseResolve!: () => void;
        const released = new Promise<void>((resolve) => {
          releaseResolve = resolve;
        });
        const response = deferred<{ status: number; data: string }>();
        const harness = await createPublicNamingClient(network, logger, {
          serverList: ['127.0.0.1:8848', '127.0.0.2:8848'],
          aliyunCredentialsProvider: async () => {
            if (block) {
              block = false;
              enteredResolve();
              await released;
            }
            return { accessKeyId: 'test-ak', accessKeySecret: 'test-sk' };
          },
          httpclient: {
            request: async (url: string, options: any) => {
              httpRequests.push({ url, options });
              if (httpRequests.length === 1) {
                return { status: 200, data: 'ok' };
              }
              if (httpRequests.length === 2) {
                block = true;
                return await response.promise;
              }
              return { status: 200, data: 'ok' };
            },
          },
        });
        client = harness.client;
        connection = harness.connection;
        const current = client;
        await current.registerInstance(plain, persistent);
        assert.strictEqual(httpRequests.length, 1, 'warm request sent');
        assert((current as any)._delegate.httpProxy instanceof NamingProxy);
        const pending = current.registerInstance(plain, persistent).then(
          () => null,
          (error: unknown) => error,
        );
        await waitFor(() => httpRequests.length === 2);
        if (failure === 'connection failure') {
          response.reject(new Error('connection lost'));
        } else {
          response.resolve({ status: 500, data: 'server failed' });
        }
        await entered;
        assert.strictEqual(httpRequests.length, 2, 'the retry is blocked before its send');
        const hold = holdDelegateCleanup(current);
        let closing: Promise<void>;
        if (order === 'credentials-then-close') {
          releaseResolve();
          closing = current.close();
          client = null;
        } else {
          closing = current.close();
          client = null;
          releaseResolve();
        }
        const error = await pending;
        hold.release();
        assert(error instanceof Error);
        assert.match(error.message, /client is closed/);
        assert.strictEqual(httpRequests.length, 2, 'no next-server call after close starts');
        await closing;
      });
    }
  }

  it('[LC-06] rejects public operations after close without creating the HTTP proxy', async () => {
    const current = client!;
    const delegate = (current as any)._delegate;
    assert.strictEqual(delegate.httpProxy, null);
    assert.strictEqual(httpRequests.length, 0);

    await current.close();
    client = null;
    await assertClosedClient(current, null);
    assert.strictEqual(delegate.httpProxy, null, 'the HTTP proxy was never created');
    assert.strictEqual(delegate.httpReady, false);
    assert.strictEqual(httpRequests.length, 0);
  });
});

describe('HTTP NamingProxy shutdown', () => {
  let proxy: NamingProxy | null;

  afterEach(async () => {
    if (proxy) {
      await proxy.close();
      proxy = null;
    }
  });

  it('[LC-06] rejects direct HTTP calls without resolving credentials after close', async () => {
    let credentialCalls = 0;
    let requests = 0;
    proxy = new NamingProxy({
      logger,
      serverList: '127.0.0.1:8848',
      aliyunCredentialsProvider: async () => {
        credentialCalls++;
        return { accessKeyId: 'test-ak', accessKeySecret: 'test-sk' };
      },
      httpclient: {
        request: async () => {
          requests++;
          return { status: 200, data: 'ok' };
        },
      },
    });
    await proxy.ready();
    await proxy.close();
    const error = await proxy._callServer('127.0.0.1:8848', 'POST', '/test').then(
      () => null,
      (error: unknown) => error,
    );

    assert.strictEqual(credentialCalls, 0, 'closed proxy does not resolve credentials');
    assert.strictEqual(requests, 0, 'closed proxy does not send');
    assert(error instanceof Error);
    assert.match(error.message, /client is closed/);
  });

  it('[LC-06] cancels legacy domain retries when the first request fails after close', async () => {
    const entered = deferred<void>();
    const response = deferred<{ status: number; data: string }>();
    let requests = 0;
    proxy = new NamingProxy({
      logger,
      httpclient: {
        request: async () => {
          requests++;
          entered.resolve();
          return requests === 1 ? await response.promise : { status: 200, data: 'ok' };
        },
      },
    });
    await proxy.ready();
    proxy.nacosDomain = '127.0.0.1:8848';
    const pending = proxy._reqAPI('/test', {}, 'POST').then(
      () => null,
      (error: unknown) => error,
    );
    await entered.promise;
    await proxy.close();
    response.resolve({ status: 500, data: 'server failed' });
    const error = await pending;

    assert.strictEqual(requests, 1, 'no domain retry after close');
    assert(error instanceof Error);
    assert.match(error.message, /client is closed/);
  });

  it('[LC-06] owns an unref endpoint refresh timer and clears it on close', async () => {
    proxy = new NamingProxy({
      logger,
      endpoint: '127.0.0.1:8849',
      vipSrvRefInterMillis: 20,
      httpclient: { request: async () => ({ status: 200, data: '127.0.0.1:8848' }) },
    });
    await proxy.ready();
    const timer = (proxy as any)._refreshTimer as NodeJS.Timeout;
    assert(timer, 'the endpoint refresh timer has an owner');
    assert.strictEqual(timer.hasRef(), false, 'the refresh timer does not keep Node alive');
    await proxy.close();
    assert.strictEqual((proxy as any)._refreshTimer, null, 'close releases the refresh timer');
    assert.strictEqual((timer as any)._destroyed, true, 'close cancels the scheduled timeout');
  });

  it('[LC-06] sends no endpoint GET when the refresh interval elapses after close', async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    proxy = new NamingProxy({
      logger,
      endpoint: '127.0.0.1:8849',
      vipSrvRefInterMillis: 10,
      httpclient: {
        request: async (url, options) => {
          requests.push({ url, method: options?.method });
          return { status: 200, data: '127.0.0.1:8848' };
        },
      },
    });
    await proxy.ready();
    assert.deepStrictEqual(requests, [
      { url: 'http://127.0.0.1:8849/nacos/serverlist', method: 'GET' },
    ]);
    await proxy.close();
    await delay(30);
    assert.strictEqual(requests.length, 1, 'no endpoint GET after awaited close');
  });

  it('[LC-06] ignores an endpoint response that resolves after close during startup', async () => {
    const entered = deferred<void>();
    const response = deferred<{ status: number; data: string }>();
    let requests = 0;
    proxy = new NamingProxy({
      logger,
      endpoint: '127.0.0.1:8849',
      vipSrvRefInterMillis: 10,
      httpclient: {
        request: async () => {
          requests++;
          entered.resolve();
          return await response.promise;
        },
      },
    });
    const ready = proxy.ready();
    await entered.promise;
    await proxy.close();
    response.resolve({ status: 200, data: '127.0.0.1:8848' });
    await ready;

    assert.deepStrictEqual(proxy.serversFromEndpoint, [], 'late response changes no server state');
    assert.strictEqual(proxy.lastSrvRefTime, 0);
    assert.strictEqual((proxy as any)._refreshTimer, null, 'startup does not restart the timer');
    await delay(30);
    await proxy._refreshSrvIfNeed();
    assert.strictEqual(requests, 1, 'closed proxy cannot refresh the endpoint');
  });

  it('preserves next-server HTTP retries while the proxy is open', async () => {
    const requests: string[] = [];
    proxy = new NamingProxy({
      logger,
      serverList: ['127.0.0.1:8848', '127.0.0.2:8848'],
      httpclient: {
        request: async (url) => {
          requests.push(url);
          return requests.length === 1
            ? { status: 500, data: 'server failed' }
            : { status: 200, data: 'ok' };
        },
      },
    });
    await proxy.ready();
    assert.strictEqual(await proxy._reqAPI('/test', {}, 'POST'), 'ok');
    assert.strictEqual(requests.length, 2);
    assert.notStrictEqual(requests[0], requests[1]);
  });
});
