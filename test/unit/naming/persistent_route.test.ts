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
import { Instance } from '../../../packages/client/src/naming/instance';
import { SERVER_PERSISTENT_INSTANCE_BY_GRPC } from '../../../packages/client/src/naming/const';
import {
  NacosConnectionError,
  NacosValidationError,
} from '../../../packages/client/src/common/errors';
import { ControlledNamingTransport } from '../../support/naming_controlled_transport';

const logger = { info() {}, debug() {}, warn() {}, error() {} };
/** The wire key from AbilityKey.SERVER_PERSISTENT_INSTANCE_BY_GRPC. */
const PERSISTENT_ABILITY = 'supportPersistentInstanceByGrpc';
const plain = 'unit.persistent';
const persistent = { ip: '10.0.0.9', port: 8848, ephemeral: false };

function ok(): any {
  return { resultCode: 200 };
}

async function waitUntil(check: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

describe('test/unit/naming/persistent_route.test.ts', () => {
  let transport: ControlledNamingTransport;
  let delegate: NamingClientProxyDelegate;
  let httpCalls: string[];
  let httpInstances: any[];
  let httpProxyCreated: number;
  let httpReadyCalls: number;

  beforeEach(() => {
    transport = new ControlledNamingTransport();
    httpCalls = [];
    httpInstances = [];
    httpProxyCreated = 0;
    httpReadyCalls = 0;
    const httpProxy = {
      registerService: async (serviceName: string, groupName: string, instance: any) => {
        httpCalls.push('register');
        httpInstances.push({ serviceName, groupName, instance });
        return 'ok';
      },
      deregisterService: async (serviceName: string, instance: any) => {
        httpCalls.push('deregister');
        httpInstances.push({ serviceName, instance });
        return 'ok';
      },
      ready: async () => {
        httpReadyCalls += 1;
      },
      _close: async () => {},
    };
    delegate = new NamingClientProxyDelegate({
      namespace: 'public',
      logger,
      grpcProxy: new GrpcNamingProxy({ transportClient: transport, logger }),
      createHttpProxy: () => {
        httpProxyCreated += 1;
        return httpProxy as any;
      },
      transport,
      redoIntervalMs: 1000,
    });
    delegate.start();
  });

  afterEach(async () => {
    await delegate.close();
    transport.close();
  });

  it('[M5] does not create or ready the HTTP fallback in gRPC mode', async () => {
    await delegate.ready();
    assert.strictEqual(httpProxyCreated, 0);
    assert.strictEqual(httpReadyCalls, 0);
    await delegate.close();
  });

  it('[NAM-16][NAM-56] uses PersistentInstanceRequest and never redoes it', async () => {
    assert.strictEqual(SERVER_PERSISTENT_INSTANCE_BY_GRPC, PERSISTENT_ABILITY);
    transport.setAbility(PERSISTENT_ABILITY, true);
    await delegate.ready();
    assert.strictEqual(httpProxyCreated, 0);
    const call = delegate.registerInstance(plain, persistent);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'PersistentInstanceRequest');
    assert.strictEqual(transport.requests[0].message.type, 'registerInstance');
    assert.strictEqual(transport.requests[0].message.instance.ephemeral, false);
    transport.respond(0, ok());
    await call;
    assert.strictEqual(httpProxyCreated, 0, 'the gRPC route never builds the HTTP proxy');

    assert.deepStrictEqual(
      delegate['registry'].all(),
      [],
      'persistent instances have no redo record',
    );

    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 1, 'reconnect must not replay persistent state');
  });

  it('[NAM-17] falls back to HTTP when the ability is absent', async () => {
    await delegate.registerInstance(plain, persistent);
    assert.deepStrictEqual(httpCalls, ['register']);
    assert.strictEqual(httpProxyCreated, 1);
    assert.strictEqual(httpReadyCalls, 1);
    assert.strictEqual(transport.requests.length, 0);
    assert.deepStrictEqual(delegate['registry'].all(), []);
  });

  it('[NAM-17] treats an explicitly unsupported ability as HTTP', async () => {
    transport.setAbility(PERSISTENT_ABILITY, false);
    await delegate.registerInstance(plain, persistent);
    assert.deepStrictEqual(httpCalls, ['register']);
    assert.strictEqual(transport.requests.length, 0);
  });

  it('[NAM-23] deregisters a persistent instance over gRPC when supported', async () => {
    transport.setAbility(PERSISTENT_ABILITY, true);
    const call = delegate.deregisterInstance(plain, persistent);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'PersistentInstanceRequest');
    assert.strictEqual(transport.requests[0].message.type, 'deregisterInstance');
    assert.strictEqual(transport.requests[0].message.instance.ephemeral, false);
    transport.respond(0, ok());
    await call;
  });

  it('[NAM-24] deregisters a persistent instance over HTTP when the ability is absent', async () => {
    await delegate.deregisterInstance(plain, persistent);
    assert.deepStrictEqual(httpCalls, ['deregister']);
    assert.strictEqual(transport.requests.length, 0);
  });

  it('[NAM-29] surfaces a thrown transport failure once and creates no redo record', async () => {
    transport.setAbility(PERSISTENT_ABILITY, true);
    const call = delegate.registerInstance(plain, persistent);
    await waitUntil(() => transport.requests.length === 1);
    transport.fail(0, new NacosConnectionError('connection lost'));
    await assert.rejects(() => call, /connection lost/);

    // The delegate issues exactly one transport request per logical call. The
    // bounded runtime retry budget lives in RpcTransportClient (CON-14), covered
    // by test/unit/remote/rpc_client_retry.test.ts, not here.
    assert.strictEqual(transport.requests.length, 1);
    assert.deepStrictEqual(delegate['registry'].all(), []);

    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(
      transport.requests.length,
      1,
      'no redo record means reconnect sends nothing',
    );
  });

  it('[NAM-29] surfaces a persistent failure and creates no background retry', async () => {
    transport.setAbility(PERSISTENT_ABILITY, true);
    const call = delegate.registerInstance(plain, persistent);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, { resultCode: 500, errorCode: 500, message: 'rejected' });
    await assert.rejects(() => call, /rejected/);

    assert.deepStrictEqual(delegate['registry'].all(), []);
    delegate.redoService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 1, 'no redo record means no retry');
  });

  it('[closed] rejects every write and read before selecting a route with an existing HTTP proxy', async () => {
    await delegate.registerInstance(plain, persistent);
    assert.strictEqual(httpProxyCreated, 1);
    assert.deepStrictEqual(httpCalls, ['register']);
    httpCalls.length = 0;
    await delegate.close();

    const requestsBefore = transport.requests.length;
    const readyBefore = httpReadyCalls;
    const ephemeral = { ip: '10.0.0.10', port: 8848 };
    await assert.rejects(() => delegate.registerInstance(plain, persistent), /client is closed/);
    await assert.rejects(() => delegate.deregisterInstance(plain, persistent), /client is closed/);
    await assert.rejects(
      () => delegate.registerInstance('unit.closed.ephemeral', ephemeral),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate.deregisterInstance('unit.closed.ephemeral', ephemeral),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate.batchRegisterInstance('unit.closed.ephemeral', [ephemeral]),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate.batchDeregisterInstance('unit.closed.ephemeral', [ephemeral]),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate.host.getServiceInfo('DEFAULT_GROUP@@unit.closed.read'),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate.host.getServiceInfoDirectlyFromServer('DEFAULT_GROUP@@unit.closed.read'),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate['subscriptions'].ensureSubscribed('DEFAULT_GROUP@@unit.closed.read'),
      /client is closed/,
    );
    delegate.host.subscribe(
      { serviceName: 'DEFAULT_GROUP@@unit.closed.read', clusters: '' },
      () => {},
    );
    delegate.start();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(httpProxyCreated, 1, 'the existing HTTP proxy is not rebuilt');
    assert.strictEqual(httpReadyCalls, readyBefore, 'the HTTP fallback is not readied again');
    assert.deepStrictEqual(httpCalls, [], 'no HTTP request is sent after close');
    assert.strictEqual(
      transport.requests.length,
      requestsBefore,
      'no gRPC request is sent after close',
    );
    assert.deepStrictEqual(
      delegate['registry'].all(),
      [],
      'no instance record is created after close',
    );
    assert.deepStrictEqual(
      delegate['subscriptions'].all(),
      [],
      'no subscription record is created after close',
    );
    assert.strictEqual((delegate.redoService as any).timer, null, 'redo timers are not recreated');
    assert.strictEqual(
      (transport as any).events.listenerCount('change'),
      0,
      'connection listeners are not recreated',
    );
  });

  it('[closed] rejects persistent writes without creating the HTTP proxy after close', async () => {
    await delegate.close();

    const requestsBefore = transport.requests.length;
    await assert.rejects(() => delegate.registerInstance(plain, persistent), /client is closed/);
    await assert.rejects(() => delegate.deregisterInstance(plain, persistent), /client is closed/);
    await assert.rejects(
      () => delegate.registerInstance('unit.closed.ephemeral', { ip: '10.0.0.11', port: 8848 }),
      /client is closed/,
    );
    await assert.rejects(
      () => delegate.host.getServiceInfo('DEFAULT_GROUP@@unit.closed.read'),
      /client is closed/,
    );
    delegate.start();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(httpProxyCreated, 0, 'the HTTP proxy is never created after close');
    assert.deepStrictEqual(httpCalls, []);
    assert.strictEqual(httpReadyCalls, 0);
    assert.strictEqual(transport.requests.length, requestsBefore);
    assert.deepStrictEqual(delegate['registry'].all(), []);
    assert.deepStrictEqual(delegate['subscriptions'].all(), []);
    assert.strictEqual((delegate.redoService as any).timer, null);
    assert.strictEqual((transport as any).events.listenerCount('change'), 0);
  });

  it('[NAM-76] strips a matching prefix from the persistent HTTP fallback instance', async () => {
    const grouped = `DEFAULT_GROUP@@${plain}`;
    const nested = { ...persistent, serviceName: grouped };
    await delegate.registerInstance(plain, nested);
    assert.deepStrictEqual(httpCalls, ['register']);
    assert.strictEqual(httpInstances[0].serviceName, grouped);
    assert.strictEqual(httpInstances[0].groupName, 'DEFAULT_GROUP');
    assert.strictEqual(httpInstances[0].instance.serviceName, plain);
    assert.strictEqual(nested.serviceName, grouped, 'the caller instance is not mutated');

    await delegate.deregisterInstance(plain, nested);
    assert.deepStrictEqual(httpCalls, ['register', 'deregister']);
    assert.strictEqual(httpInstances[1].instance.serviceName, plain);
  });

  it('[NAM-76] strips a matching prefix from the persistent gRPC instance', async () => {
    const grouped = `DEFAULT_GROUP@@${plain}`;
    transport.setAbility(PERSISTENT_ABILITY, true);
    const call = delegate.registerInstance(plain, { ...persistent, serviceName: grouped });
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'PersistentInstanceRequest');
    assert.strictEqual(transport.requests[0].message.serviceName, plain);
    assert.strictEqual(transport.requests[0].message.instance.serviceName, plain);
    transport.respond(0, ok());
    await call;
  });

  it('[NAM-76] rejects a mismatched prefix before choosing the persistent route', async () => {
    const mismatched = { ...persistent, serviceName: `OTHER_GROUP@@${plain}` };
    transport.setAbility(PERSISTENT_ABILITY, true);
    transport.autoRespond = () => ok();
    await assert.rejects(
      () => delegate.registerInstance(plain, mismatched),
      (error: Error) => {
        assert(error instanceof NacosValidationError);
        assert.match(error.message, /wrong group name prefix of instance service name/);
        return true;
      },
    );
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(httpProxyCreated, 0);

    transport.setAbility(PERSISTENT_ABILITY, false);
    await assert.rejects(
      () => delegate.deregisterInstance(plain, mismatched),
      NacosValidationError,
    );
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(httpProxyCreated, 0);
    assert.deepStrictEqual(httpCalls, []);
  });

  it('[NAM-76] keeps an SDK-owned copy while the persistent HTTP fallback waits for readiness', async () => {
    const forms = [
      { label: 'plain', serviceName: (svc: string) => svc, expected: (svc: string) => svc },
      {
        label: 'absent',
        serviceName: (_svc: string) => undefined,
        expected: (_svc: string) => undefined,
      },
      {
        label: 'prefixed',
        serviceName: (svc: string) => `DEFAULT_GROUP@@${svc}`,
        expected: (svc: string) => svc,
      },
    ];
    for (const form of forms) {
      let notifyReady!: () => void;
      let releaseReady!: () => void;
      const readyStarted = new Promise<void>((resolve) => {
        notifyReady = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
      const calls: Array<{ serviceName: string; groupName: string; instance: any }> = [];
      const httpProxy = {
        registerService: async (serviceName: string, groupName: string, instance: any) => {
          calls.push({ serviceName, groupName, instance });
          return 'ok';
        },
        deregisterService: async (serviceName: string, instance: any) => {
          calls.push({ serviceName, groupName: '', instance });
          return 'ok';
        },
        ready: async () => {
          notifyReady();
          await gate;
        },
        _close: async () => {},
      };
      const localTransport = new ControlledNamingTransport();
      const localDelegate = new NamingClientProxyDelegate({
        namespace: 'public',
        logger,
        grpcProxy: new GrpcNamingProxy({ transportClient: localTransport, logger }),
        createHttpProxy: () => httpProxy as any,
        transport: localTransport,
        redoIntervalMs: 1000,
      });
      try {
        const svc = `unit.persistent.copy.${form.label}`;
        const caller = new Instance({
          ip: '10.0.0.9',
          port: 8848,
          ephemeral: false,
          serviceName: form.serviceName(svc),
          metadata: { version: '1' },
        });
        const registration = localDelegate.registerInstance(svc, caller);
        await readyStarted;
        caller.ip = '10.0.0.99';
        caller.port = 9090;
        caller.serviceName = `OTHER@@${svc}`;
        caller.metadata.version = '2';
        releaseReady();
        await registration;

        assert.strictEqual(calls.length, 1, `${form.label}: one HTTP register call`);
        assert.strictEqual(calls[0].serviceName, `DEFAULT_GROUP@@${svc}`);
        assert.strictEqual(calls[0].groupName, 'DEFAULT_GROUP');
        assert.strictEqual(calls[0].instance.ip, '10.0.0.9', `${form.label}: original ip`);
        assert.strictEqual(calls[0].instance.port, 8848, `${form.label}: original port`);
        assert.strictEqual(
          calls[0].instance.serviceName,
          form.expected(svc),
          `${form.label}: validated service name`,
        );
        assert.deepStrictEqual(
          calls[0].instance.metadata,
          { version: '1' },
          `${form.label}: copied metadata`,
        );
      } finally {
        await localDelegate.close();
        localTransport.close();
      }
    }
  });

  it('[NAM-76] keeps an SDK-owned copy for the persistent gRPC instance', async () => {
    transport.setAbility(PERSISTENT_ABILITY, true);
    const svc = 'unit.persistent.grpc.copy';
    const caller = new Instance({
      ip: '10.0.0.9',
      port: 8848,
      ephemeral: false,
      serviceName: `DEFAULT_GROUP@@${svc}`,
      metadata: { version: '1' },
    });
    const call = delegate.registerInstance(svc, caller);
    await waitUntil(() => transport.requests.length === 1);
    caller.ip = '10.0.0.99';
    caller.port = 9090;
    caller.serviceName = `OTHER@@${svc}`;
    caller.metadata.version = '2';

    const sent = transport.requests[0].message.instance;
    assert.strictEqual(transport.requests[0].message.serviceName, svc);
    assert.strictEqual(sent.ip, '10.0.0.9');
    assert.strictEqual(sent.port, 8848);
    assert.strictEqual(sent.serviceName, svc);
    assert.deepStrictEqual(sent.metadata, { version: '1' });
    transport.respond(0, ok());
    await call;
  });
});
