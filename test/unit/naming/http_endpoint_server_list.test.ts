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

import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';
import { NamingProxy } from '../../../packages/client/src/naming/proxy';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function startNamingServer(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        name: 'unit.service',
        groupName: 'DEFAULT_GROUP',
        clusters: '',
        cacheMillis: 10000,
        hosts: [
          {
            ip: '10.0.0.1',
            port: 8848,
            weight: 1,
            healthy: true,
            enabled: true,
            ephemeral: true,
            clusterName: 'DEFAULT',
            serviceName: 'unit.service',
            metadata: {},
          },
        ],
        lastRefTime: Date.now(),
        checksum: '',
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, port: (server.address() as AddressInfo).port };
}

async function startEndpointServer(body: string): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, port: (server.address() as AddressInfo).port };
}

describe('test/unit/naming/http_endpoint_server_list.test.ts', () => {
  it('CON-23: parses endpoint serverlists with LF endings and surrounding whitespace', async () => {
    const naming = await startNamingServer();
    try {
      for (const body of [`127.0.0.1:${naming.port}\n`, `\n 127.0.0.1:${naming.port} \r\n\r\n`]) {
        const endpoint = await startEndpointServer(body);
        const client = new NacosNamingClient({
          logger,
          transport: 'http',
          endpoint: `127.0.0.1:${endpoint.port}`,
          namespace: 'public',
          vipSrvRefInterMillis: 60000,
        });
        try {
          await client.ready();
          const hosts = await client.getAllInstances('unit.service', 'DEFAULT_GROUP', '', false);
          assert.strictEqual(hosts.length, 1);
          assert.strictEqual(hosts[0].ip, '10.0.0.1');
        } finally {
          await client.close();
          endpoint.server.close();
        }
      }
    } finally {
      naming.server.close();
    }
  });

  it('CON-23: defaults portless endpoint addresses to 8848 and drops blank lines', async () => {
    const proxy = new NamingProxy({
      logger,
      endpoint: '127.0.0.1:8849',
      vipSrvRefInterMillis: 60000,
      httpclient: {
        request: async () => ({ status: 200, data: '\n 127.0.0.1 \r\n127.0.0.2:9848\r\n\r\n' }),
      },
    });
    try {
      await proxy.ready();
      assert.deepStrictEqual(proxy.serversFromEndpoint, ['127.0.0.1:8848', '127.0.0.2:9848']);
    } finally {
      await proxy.close();
    }
  });
});
