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
import {
  ControlledGrpcNetwork,
  createPublicNamingClient,
} from '../../support/controlled_grpc_network';
import { NamingGrpcTestServer } from '../../support/naming_grpc_test_server';

describe('test/unit/naming/default_logger.test.ts', () => {
  it('[LC-10] defaults the HTTP naming logger to console when omitted', async () => {
    const requests: string[] = [];
    const client = new NacosNamingClient({
      transport: 'http',
      serverAddr: '127.0.0.1:8848',
      httpclient: {
        request: async (url: string) => {
          requests.push(url);
          return { status: 200, data: JSON.stringify({ status: 'UP' }) };
        },
      },
    });
    try {
      assert.strictEqual(client.logger, console);
      await client.ready();
      assert.strictEqual(await client.getServerStatus(), 'UP');
      assert(requests.length > 0, 'the client should operate with the default logger');
    } finally {
      await client.close();
    }
  });

  it('[LC-10] defaults the gRPC naming logger to console when omitted', async () => {
    const server = new NamingGrpcTestServer();
    const network = new ControlledGrpcNetwork((request, target) => server.respond(request, target));
    const client = new NacosNamingClient({ serverList: '127.0.0.1:8848' });
    client.on('error', () => {});
    const connection = (client as any)._connection;
    connection.options.createGrpcClient = (serverAddr: string) =>
      network.createClient(connection.options.common, serverAddr, 'naming', client.logger, () =>
        connection.getAuthHeaders(),
      );
    connection.baseDelay = 10;
    connection.maxDelay = 20;
    connection.healthCheckIdle = 100000;
    try {
      assert.strictEqual(client.logger, console);
      await client.ready();
      assert.strictEqual(network.connections.length, 1);
      assert.strictEqual(await client.getServerStatus(), 'UP');
    } finally {
      await client.close();
    }
  });

  it('[LC-10] still rejects an explicit null logger', () => {
    assert.throws(
      () =>
        new NacosNamingClient({
          logger: null as any,
          serverList: '127.0.0.1:8848',
        }),
      { code: 'ERR_ASSERTION' },
    );
  });
});
