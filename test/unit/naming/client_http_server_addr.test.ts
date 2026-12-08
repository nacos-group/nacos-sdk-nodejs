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
import * as http from 'http';
import { AddressInfo } from 'net';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

interface NamingFixture {
  server: http.Server;
  port: number;
  requests: string[];
}

async function startNamingServer(): Promise<NamingFixture> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url || '');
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
  return { server, port: (server.address() as AddressInfo).port, requests };
}

async function startEndpointServer(
  serverAddr: string,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.end(serverAddr);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, port: (server.address() as AddressInfo).port };
}

async function closeClient(client: NacosNamingClient): Promise<void> {
  await client.close();
  const proxy = (client as any)._serverProxy;
  if (proxy && typeof proxy.close === 'function') {
    proxy.close();
  }
}

async function discover(client: NacosNamingClient): Promise<void> {
  await client.ready();
  const hosts = await client.getAllInstances('unit.service', 'DEFAULT_GROUP', '', false);
  assert.strictEqual(hosts.length, 1);
  assert.strictEqual(hosts[0].ip, '10.0.0.1');
}

describe('test/unit/naming/client_http_server_addr.test.ts', () => {
  it('CON-08: HTTP naming accepts the new serverAddr option', async () => {
    const naming = await startNamingServer();
    const client = new NacosNamingClient({
      logger,
      transport: 'http',
      serverAddr: `127.0.0.1:${naming.port}`,
      namespace: 'public',
    });
    try {
      await discover(client);
      assert.ok(
        naming.requests.some((url) => url.includes('/nacos/v1/ns/instance/list')),
        `the naming server should be called, got: ${naming.requests.join(', ')}`,
      );
    } finally {
      await closeClient(client);
      naming.server.close();
    }
  });

  it('CON-08: HTTP naming keeps the deprecated serverList option working', async () => {
    const naming = await startNamingServer();
    const client = new NacosNamingClient({
      logger,
      transport: 'http',
      serverList: `127.0.0.1:${naming.port}`,
      namespace: 'public',
    });
    try {
      await discover(client);
      assert.ok(naming.requests.length > 0);
    } finally {
      await closeClient(client);
      naming.server.close();
    }
  });

  it('CON-08: the new serverAddr wins when both names are set', async () => {
    const preferred = await startNamingServer();
    const deprecated = await startNamingServer();
    const client = new NacosNamingClient({
      logger,
      transport: 'http',
      serverAddr: `127.0.0.1:${preferred.port}`,
      serverList: `127.0.0.1:${deprecated.port}`,
      namespace: 'public',
    });
    try {
      await discover(client);
      assert.ok(preferred.requests.length > 0, 'the new serverAddr should be used');
      assert.strictEqual(deprecated.requests.length, 0, 'the deprecated name must lose');
    } finally {
      await closeClient(client);
      preferred.server.close();
      deprecated.server.close();
    }
  });

  it('CON-08: endpoint wins over serverAddr for HTTP naming', async () => {
    const naming = await startNamingServer();
    const unused = await startNamingServer();
    const endpoint = await startEndpointServer(`127.0.0.1:${naming.port}`);
    const client = new NacosNamingClient({
      logger,
      transport: 'http',
      endpoint: `127.0.0.1:${endpoint.port}`,
      serverAddr: `127.0.0.1:${unused.port}`,
      namespace: 'public',
    });
    try {
      await discover(client);
      assert.ok(naming.requests.length > 0, 'the endpoint-provided server should be used');
      assert.strictEqual(unused.requests.length, 0, 'serverAddr must lose to endpoint');
    } finally {
      await closeClient(client);
      naming.server.close();
      unused.server.close();
      endpoint.server.close();
    }
  });
});
