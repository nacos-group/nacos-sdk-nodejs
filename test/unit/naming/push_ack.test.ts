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
import { NamingClientProxyDelegate } from '../../../packages/client/src/naming/register_proxy_delegate';
import { GrpcNamingProxy } from '../../../packages/client/src/naming/grpc_proxy';
import { Host } from '../../../packages/client/src/naming/interface';
import { PayloadCodec } from '../../../packages/client/src/remote/payload_codec';
import { ControlledNamingTransport } from '../../support/naming_controlled_transport';

const logger = { info() {}, debug() {}, warn() {}, error() {} };
const grouped = 'DEFAULT_GROUP@@unit.push';
const plain = 'unit.push';

function host(ip: string): Host {
  return { ip, port: 8848, weight: 1, healthy: true, enabled: true, clusterName: 'DEFAULT' };
}

function ok(): any {
  return { resultCode: 200 };
}

function decodeRaw(type: string, body: any): any {
  return new PayloadCodec().decode({
    metadata: { type, clientIp: '', headers: {} },
    body: { value: Buffer.from(JSON.stringify(body)), typeUrl: '' },
  }).body;
}

function view(name: string, hosts: Host[]): any {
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

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('test/unit/naming/push_ack.test.ts', () => {
  let transport: ControlledNamingTransport;
  let delegate: NamingClientProxyDelegate;
  let reactorErrors: Error[];
  let clientErrors: unknown[];

  beforeEach(() => {
    transport = new ControlledNamingTransport();
    reactorErrors = [];
    clientErrors = [];
    delegate = new NamingClientProxyDelegate({
      namespace: 'public',
      logger,
      grpcProxy: new GrpcNamingProxy({ transportClient: transport, logger }),
      httpProxy: {
        registerService: async () => 'ok',
        deregisterService: async () => 'ok',
        ready: async () => {},
        _close: async () => {},
      } as any,
      transport,
      redoIntervalMs: 100000,
      onError: (error) => clientErrors.push(error),
    });
    delegate.host.on('error', (error: Error) => reactorErrors.push(error));
    delegate.start();
  });

  afterEach(async () => {
    await delegate.close();
    transport.close();
  });

  async function warmCache(hosts: Host[] = [host('10.0.0.1')]): Promise<void> {
    const pending = delegate.host.getServiceInfo(grouped);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, decodeRaw('SubscribeServiceResponse', view(plain, hosts)));
    await pending;
  }

  function subscribe(listener: (hosts: Host[]) => void): void {
    delegate.host.subscribe({ serviceName: grouped, clusters: '' }, listener);
  }

  function push(serviceInfo: any, requestId = 'r1'): any {
    return transport.push(decodeRaw('NotifySubscriberRequest', { requestId, serviceInfo }));
  }

  function cachedHosts(): string[] {
    const info = delegate.host.getServiceInfoMap[grouped];
    return info ? info.hosts.map((item) => item.ip) : [];
  }

  it('[NAM-66] accepts a valid push, updates the cache, and returns the success ACK', async () => {
    await warmCache();
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);

    const ack = push(
      { name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.2')] },
      'push-1',
    );
    assert.deepStrictEqual(ack, {
      __type: 'NotifySubscriberResponse',
      requestId: 'push-1',
      resultCode: 200,
      message: 'success',
    });
    assert.deepStrictEqual(cachedHosts(), ['10.0.0.2'], 'the cache changes before notification');
    await waitUntil(() => delivered.some((hosts) => hosts.some((item) => item.ip === '10.0.0.2')));
    assert.strictEqual(transport.requests.length, 1, 'a push is not a request');
  });

  it('[NAM-44] isolates a throwing listener without blocking the ACK or the cache', async () => {
    await warmCache();
    const thrown = new Error('listener exploded');
    const delivered: Host[][] = [];
    subscribe(() => {
      throw thrown;
    });
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);
    await waitUntil(() => reactorErrors.includes(thrown));
    const errorsBefore = reactorErrors.length;

    const ack = push({ name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.2')] });
    assert.strictEqual(ack.resultCode, 200);
    assert.deepStrictEqual(cachedHosts(), ['10.0.0.2']);
    await waitUntil(() => delivered.some((hosts) => hosts.some((item) => item.ip === '10.0.0.2')));
    await waitUntil(() => reactorErrors.length > errorsBefore);
    assert.strictEqual(reactorErrors[reactorErrors.length - 1], thrown);
    assert.strictEqual(transport.requests.length, 1, 'a failing listener does not retry');
  });

  it('[NAM-67] sends the ACK while a listener Promise is still pending', async () => {
    await warmCache();
    let calls = 0;
    const releases: Array<() => void> = [];
    subscribe(() => {
      calls += 1;
      return new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    });
    await waitUntil(() => calls === 1);

    const ack = push({ name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.2')] });
    assert.deepStrictEqual(ack, {
      __type: 'NotifySubscriberResponse',
      requestId: 'r1',
      resultCode: 200,
      message: 'success',
    });
    assert.deepStrictEqual(cachedHosts(), ['10.0.0.2'], 'the accepted cache is readable at once');
    await waitUntil(() => calls === 2);

    for (const release of releases) release();
    await settle();
    assert.strictEqual(calls, 2, 'a later settle does not repeat the notification or ACK');
  });

  it('[NAM-68] keeps the cache and the ACK when a listener rejects', async () => {
    await warmCache();
    const rejection = new Error('listener rejected');
    subscribe(() => Promise.reject(rejection));
    await waitUntil(() => reactorErrors.includes(rejection));

    const ack = push({ name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.2')] });
    assert.strictEqual(ack.resultCode, 200);
    assert.deepStrictEqual(cachedHosts(), ['10.0.0.2'], 'the cache is not rolled back');
    await waitUntil(() => reactorErrors.filter((error) => error === rejection).length >= 2);
    assert.strictEqual(transport.requests.length, 1, 'no Config-style retry is introduced');
  });

  it('[NAM-69] ACKs a duplicate view without notifying again', async () => {
    await warmCache();
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);

    const payload = { name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.1')] };
    assert.strictEqual(push(payload, 'dup-1').resultCode, 200);
    assert.strictEqual(push(payload, 'dup-2').resultCode, 200);
    await settle();
    assert.strictEqual(delivered.length, 1, 'an unchanged view is not delivered twice');
    assert.strictEqual(transport.requests.length, 1);
  });

  it('[NAM-69] ACKs but ignores a push outside the current subscription', async () => {
    await warmCache();
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);

    transport.disconnect();
    transport.connect();
    const ack = push({ name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.2')] });
    assert.strictEqual(ack.resultCode, 200);
    await settle();
    assert.strictEqual(delivered.length, 1);
    assert.deepStrictEqual(
      cachedHosts(),
      ['10.0.0.1'],
      'an unconfirmed subscription ignores the view',
    );
  });

  it('[NAM-69] ACKs but does not deliver a push after the last unsubscribe', async () => {
    await warmCache();
    const delivered: Host[][] = [];
    const listener = (hosts: Host[]): void => {
      delivered.push(hosts);
    };
    subscribe(listener);
    await waitUntil(() => delivered.length === 1);

    delegate.host.unSubscribe({ serviceName: grouped, clusters: '' }, listener);
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, ok());
    await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

    const ack = push({ name: plain, groupName: 'DEFAULT_GROUP', hosts: [host('10.0.0.2')] });
    assert.strictEqual(ack.resultCode, 200);
    await settle();
    assert.strictEqual(delivered.length, 1);
    assert.deepStrictEqual(
      cachedHosts(),
      ['10.0.0.1'],
      'a removed listener does not update the cache',
    );
  });

  for (const [label, fields] of [
    ['absent', {}],
    ['null', { hosts: null }],
    ['non-array', { hosts: {} }],
  ] as const) {
    it(`[NAM-30][NAM-69] ignores raw push ${label} hosts and still ACKs`, async () => {
      await warmCache();
      const cached = delegate.host.getServiceInfoMap[grouped];
      const delivered: Host[][] = [];
      subscribe((hosts) => delivered.push(hosts));
      await waitUntil(() => delivered.length === 1);

      const ack = push({ name: plain, groupName: 'DEFAULT_GROUP', ...fields }, 'raw-push');
      assert.deepStrictEqual(ack, {
        __type: 'NotifySubscriberResponse',
        requestId: 'raw-push',
        resultCode: 200,
        message: 'success',
      });
      assert.strictEqual(delegate.host.getServiceInfoMap[grouped], cached);
      await settle();
      assert.strictEqual(delivered.length, 1);
      assert.deepStrictEqual(cachedHosts(), ['10.0.0.1']);
      assert.strictEqual(transport.requests.length, 1);
      assert.deepStrictEqual(reactorErrors, []);
      assert.deepStrictEqual(clientErrors, []);
    });
  }

  it('[NAM-30][NAM-66] accepts raw push empty hosts and clears the cache', async () => {
    await warmCache();
    const delivered: Host[][] = [];
    subscribe((hosts) => delivered.push(hosts));
    await waitUntil(() => delivered.length === 1);

    assert.deepStrictEqual(
      push({ name: plain, groupName: 'DEFAULT_GROUP', hosts: [] }, 'raw-empty'),
      {
        __type: 'NotifySubscriberResponse',
        requestId: 'raw-empty',
        resultCode: 200,
        message: 'success',
      },
    );
    assert.deepStrictEqual(cachedHosts(), []);
    await waitUntil(() => delivered.length === 2);
    assert.deepStrictEqual(delivered[1], []);
  });

  for (const [label, fields] of [
    ['absent', {}],
    ['null', { hosts: null }],
    ['non-array', { hosts: {} }],
    ['empty array', { hosts: [] }],
  ] as const) {
    it(`[NAM-30] handles raw resubscribe ${label} hosts with a warm cache`, async () => {
      await warmCache();
      const cached = delegate.host.getServiceInfoMap[grouped];
      const delivered: Host[][] = [];
      const listener = (hosts: Host[]): void => {
        delivered.push(hosts);
      };
      subscribe(listener);
      await waitUntil(() => delivered.length === 1);
      delegate.host.unSubscribe({ serviceName: grouped, clusters: '' }, listener);
      await waitUntil(() => transport.requests.length === 2);
      transport.respond(1, decodeRaw('SubscribeServiceResponse', ok()));
      await waitUntil(() => delegate['subscriptions'].get(grouped) === undefined);

      subscribe(listener);
      const pending = delegate.host.getServiceInfo(grouped);
      await waitUntil(() => transport.requests.length === 3 && delivered.length === 2);
      transport.respond(
        2,
        decodeRaw('SubscribeServiceResponse', {
          resultCode: 200,
          serviceInfo: { name: plain, groupName: 'DEFAULT_GROUP', ...fields },
        }),
      );
      const result = await pending;
      if (label === 'empty array') {
        assert.deepStrictEqual(result!.hosts, []);
        assert.deepStrictEqual(cachedHosts(), []);
        await waitUntil(() => delivered.length === 3);
        assert.deepStrictEqual(delivered[2], []);
      } else {
        assert.strictEqual(result, cached);
        assert.strictEqual(delegate.host.getServiceInfoMap[grouped], cached);
        assert.deepStrictEqual(cachedHosts(), ['10.0.0.1']);
        await settle();
        assert.strictEqual(
          delivered.length,
          2,
          'no change delivery beyond the new listener snapshot',
        );
      }
      assert.strictEqual(transport.requests.length, 3);
      assert.deepStrictEqual(reactorErrors, []);
      assert.deepStrictEqual(clientErrors, []);
    });
  }

  it('[NAM-69] answers a malformed push with ErrorResponse and reports it', async () => {
    const proxy = delegate['proxy'] as any;
    const proxyErrors: Error[] = [];
    proxy.on('error', (error: Error) => proxyErrors.push(error));

    const ack = transport.push({ requestId: 'bad-1' });
    assert.deepStrictEqual(ack, {
      __type: 'ErrorResponse',
      requestId: 'bad-1',
      resultCode: 500,
      errorCode: 500,
      message: 'NotifySubscriberRequest could not be decoded',
    });
    assert.strictEqual(proxyErrors.length, 1);
    assert.strictEqual(clientErrors.length, 1, 'the public client sees the background failure');
    assert.strictEqual(transport.requests.length, 0, 'a malformed push is never a request');
  });
});
