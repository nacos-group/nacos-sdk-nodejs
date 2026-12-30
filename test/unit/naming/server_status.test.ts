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
import { NacosConnectionError } from '../../../packages/client/src/common/errors';
import {
  ControlledGrpcNetwork,
  createPublicNamingClient,
} from '../../support/controlled_grpc_network';
import { NamingGrpcTestServer } from '../../support/naming_grpc_test_server';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function waitUntil(check: () => boolean, timeout = 3000, interval = 10): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

function channelRequestCount(network: ControlledGrpcNetwork): number {
  return network.connections.reduce((sum, item) => sum + item.channel.requests.length, 0);
}

describe('test/unit/naming/server_status.test.ts', () => {
  it('[CON-22] reports gRPC status from the connection through outage and recovery', async () => {
    const server = new NamingGrpcTestServer();
    const network = new ControlledGrpcNetwork((request, target) => server.respond(request, target));
    let client: NacosNamingClient | null = null;
    try {
      const harness = await createPublicNamingClient(network, logger);
      client = harness.client;
      const connection = harness.connection;

      const initialRequests = channelRequestCount(network);
      const initialConnections = network.connections.length;
      assert.strictEqual(await client.getServerStatus(), 'UP');
      assert.strictEqual(channelRequestCount(network), initialRequests, 'no request for status');
      assert.strictEqual(network.connections.length, initialConnections, 'status is read-only');

      connection.baseDelay = 150;
      connection.maxDelay = 150;
      connection.backoff = 150;
      network.connections[0].client.emit('disconnected', new Error('controlled outage'));
      assert.strictEqual(connection.state, 'UNHEALTHY');

      const outageRequests = channelRequestCount(network);
      assert.strictEqual(await client.getServerStatus(), 'DOWN');
      assert.strictEqual(channelRequestCount(network), outageRequests, 'no request during outage');
      assert.strictEqual(
        network.connections.length,
        initialConnections,
        'no connection from status',
      );

      await waitUntil(
        () =>
          network.connections.length === initialConnections + 1 && connection.state === 'RUNNING',
      );
      assert.strictEqual(await client.getServerStatus(), 'UP');
    } finally {
      if (client) await client.close();
    }
  });

  it('[CON-22] reports HTTP status and rejects status queries after close', async () => {
    let status = 'UP';
    const requests: string[] = [];
    const client = new NacosNamingClient({
      logger,
      transport: 'http',
      serverAddr: '127.0.0.1:8848',
      httpclient: {
        request: async (url: string) => {
          requests.push(url);
          return { status: 200, data: JSON.stringify({ status }) };
        },
      },
    });
    let closed = false;
    try {
      await client.ready();
      assert.strictEqual(await client.getServerStatus(), 'UP');
      assert(
        requests.some((url) => url.includes('/operator/metrics')),
        'HTTP status uses the metrics endpoint',
      );
      status = 'DOWN';
      assert.strictEqual(await client.getServerStatus(), 'DOWN');

      await client.close();
      closed = true;
      const requestsBefore = requests.length;
      await assert.rejects(
        () => client.getServerStatus(),
        (error: unknown) =>
          error instanceof NacosConnectionError && /client is closed/.test(error.message),
      );
      assert.strictEqual(requests.length, requestsBefore, 'no HTTP request after close');
    } finally {
      if (!closed) await client.close();
    }
  });
});
