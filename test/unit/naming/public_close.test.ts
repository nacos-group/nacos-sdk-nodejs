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
  createPublicNamingClient,
} from '../../support/controlled_grpc_network';
import { NamingGrpcTestServer } from '../../support/naming_grpc_test_server';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const plain = 'unit.close';
const persistent = { ip: '10.0.0.8', port: 8848, ephemeral: false };
const ephemeral = { ip: '10.0.0.9', port: 8848 };

async function delay(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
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
