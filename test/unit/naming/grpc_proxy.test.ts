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
import { GrpcNamingProxy } from '../../../packages/client/src/naming/grpc_proxy';
import { NacosAuthError, NacosServerError } from '../../../packages/client/src/common/errors';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

class FakeTransport {
  response: any = { resultCode: 200 };
  connected = true;
  requests: Array<{ message: any; type: string }> = [];
  reconnectHandler?: () => Promise<void> | void;

  isConnected(): boolean {
    return this.connected;
  }

  async request(message: any, type: string): Promise<any> {
    this.requests.push({ message, type });
    return this.response;
  }

  onReconnect(handler: () => Promise<void> | void): void {
    this.reconnectHandler = handler;
  }

  async reconnect(): Promise<void> {
    await this.reconnectHandler?.();
  }

  registerServerPushHandler(): void {}

  removeServerPushHandler(): void {}
}

function createProxy(transport: FakeTransport): GrpcNamingProxy {
  return new GrpcNamingProxy({
    transportClient: transport as any,
    namespace: 'public',
    logger,
  });
}

function createProxyWithLogs(transport: FakeTransport): {
  proxy: GrpcNamingProxy;
  info: string[];
  warn: string[];
  error: string[];
} {
  const info: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  const capture =
    (target: string[]) =>
    (...args: unknown[]) =>
      target.push(args.map((arg) => String(arg)).join(' '));
  const proxy = new GrpcNamingProxy({
    transportClient: transport as any,
    namespace: 'public',
    logger: { info: capture(info), debug() {}, warn: capture(warn), error: capture(error) },
  });
  return { proxy, info, warn, error };
}

const instance = { ip: '10.0.0.1', port: 8848 };

const operations: Array<{ name: string; run: (proxy: GrpcNamingProxy) => Promise<unknown> }> = [
  {
    name: 'registerService',
    run: (proxy) => proxy.registerService('unit.svc', 'DEFAULT_GROUP', instance),
  },
  {
    name: 'deregisterService',
    run: (proxy) => proxy.deregisterService('unit.svc', instance),
  },
  {
    name: 'queryList',
    run: (proxy) => proxy.queryList('unit.svc', '', 0, false),
  },
  {
    name: 'getServiceList',
    run: (proxy) => proxy.getServiceList(1, 10),
  },
  {
    name: 'subscribe',
    run: (proxy) => proxy.subscribe('unit.svc', 'DEFAULT_GROUP', ''),
  },
  {
    name: 'batchRegisterInstances',
    run: (proxy) => proxy.batchRegisterInstances('unit.svc', 'DEFAULT_GROUP', [instance as any]),
  },
  {
    name: 'persistentRegister',
    run: (proxy) => proxy.persistentRegister('unit.svc', 'DEFAULT_GROUP', instance as any),
  },
  {
    name: 'persistentDeregister',
    run: (proxy) => proxy.persistentDeregister('unit.svc', 'DEFAULT_GROUP', instance as any),
  },
  {
    name: 'queryView',
    run: (proxy) => proxy.queryView('unit.svc'),
  },
  {
    name: 'subscribeView',
    run: (proxy) => proxy.subscribeView('unit.svc'),
  },
  {
    name: 'unsubscribe',
    run: (proxy) => proxy.unsubscribe('unit.svc'),
  },
];

describe('test/unit/naming/grpc_proxy.test.ts', () => {
  for (const operation of operations) {
    it(`${operation.name} rejects a typed 403 with NacosAuthError`, async () => {
      const transport = new FakeTransport();
      transport.response = { resultCode: 500, errorCode: 403, message: 'forbidden' };
      const proxy = createProxy(transport);

      await assert.rejects(
        () => operation.run(proxy),
        (error: unknown) =>
          error instanceof NacosAuthError &&
          error.resultCode === 500 &&
          error.errorCode === 403 &&
          error.message.includes('forbidden'),
      );
    });

    it(`${operation.name} rejects a typed server error with NacosServerError`, async () => {
      const transport = new FakeTransport();
      transport.response = { resultCode: 500, errorCode: 500, message: 'server rejected' };
      const proxy = createProxy(transport);

      await assert.rejects(
        () => operation.run(proxy),
        (error: unknown) =>
          error instanceof NacosServerError &&
          !(error instanceof NacosAuthError) &&
          error.resultCode === 500 &&
          error.errorCode === 500 &&
          error.message.includes('server rejected'),
      );
    });
  }

  it('reports health from the current connection without sending a request', async () => {
    const transport = new FakeTransport();
    const proxy = createProxy(transport);

    assert.strictEqual(await proxy.serverHealthy(), true);
    transport.connected = false;
    assert.strictEqual(await proxy.serverHealthy(), false);
    assert.strictEqual(transport.requests.length, 0, 'serverHealthy must not send a request');
  });

  it('keeps the existing return values for resultCode 200', async () => {
    const transport = new FakeTransport();
    const proxy = createProxy(transport);

    transport.response = { resultCode: 200 };
    assert.strictEqual(await proxy.registerService('unit.svc', 'DEFAULT_GROUP', instance), 'ok');
    assert.strictEqual(await proxy.deregisterService('unit.svc', instance), 'ok');

    transport.response = {
      resultCode: 200,
      serviceInfo: {
        name: 'unit.svc',
        groupName: 'DEFAULT_GROUP',
        hosts: [instance],
        cacheMillis: 3000,
      },
    };
    const query = JSON.parse(await proxy.queryList('unit.svc', '', 0, false));
    assert.deepStrictEqual(query.hosts, [instance]);
    assert.strictEqual(query.name, 'DEFAULT_GROUP@@unit.svc');

    const subscribed = JSON.parse(await proxy.subscribe('unit.svc', 'DEFAULT_GROUP', ''));
    assert.deepStrictEqual(subscribed.hosts, [instance]);

    transport.response = { resultCode: 200, count: 1, serviceNames: ['unit.svc'] };
    assert.deepStrictEqual(await proxy.getServiceList(1, 10), {
      count: 1,
      data: ['unit.svc'],
    });
  });

  it('sends the batch type and a plain nested service name', async () => {
    const transport = new FakeTransport();
    const proxy = createProxy(transport);

    await proxy.batchRegisterInstances('GROUP_A@@unit.svc', 'GROUP_A', [instance as any]);
    const batch = transport.requests[0];
    assert.strictEqual(batch.type, 'BatchInstanceRequest');
    assert.strictEqual(batch.message.type, 'batchRegisterInstance');
    assert.strictEqual(batch.message.serviceName, 'unit.svc');
    assert.strictEqual(batch.message.groupName, 'GROUP_A');
    assert.strictEqual(batch.message.instances.length, 1);
    assert.strictEqual(batch.message.instances[0].ephemeral, true);

    await proxy.persistentRegister('unit.svc', 'DEFAULT_GROUP', instance as any);
    const persistent = transport.requests[1];
    assert.strictEqual(persistent.type, 'PersistentInstanceRequest');
    assert.strictEqual(persistent.message.instance.ephemeral, false);
  });

  it('does not replay registrations or subscriptions on reconnect', async () => {
    const transport = new FakeTransport();
    const { proxy } = createProxyWithLogs(transport);
    await proxy.registerService('unit.svc', 'DEFAULT_GROUP', instance);
    transport.response = {
      resultCode: 200,
      serviceInfo: { name: 'unit.svc', groupName: 'DEFAULT_GROUP', hosts: [instance] },
    };
    await proxy.subscribe('unit.svc', 'DEFAULT_GROUP', '');
    transport.requests.length = 0;

    // Redo owns replay after a connection change; the proxy must not subscribe
    // to reconnects or keep its own registration map.
    assert.strictEqual(transport.reconnectHandler, undefined);
    assert.strictEqual((proxy as any)._registeredInstances, undefined);
    assert.strictEqual((proxy as any)._activeSubscriptions, undefined);
    await transport.reconnect();
    assert.strictEqual(transport.requests.length, 0);
  });
});
