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
import {
  NacosConnectionError,
  NacosTimeoutError,
  NacosValidationError,
} from '../../../packages/client/src/common/errors';
import { ControlledNamingTransport } from '../../support/naming_controlled_transport';

const logger = { info() {}, debug() {}, warn() {}, error() {} };
const grouped = 'DEFAULT_GROUP@@unit.life';
const plain = 'unit.life';

function instance(ip: string, port = 8848): Instance {
  return new Instance({ ip, port });
}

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

describe('test/unit/naming/instance_lifecycle.test.ts', () => {
  let transport: ControlledNamingTransport;
  let delegate: NamingClientProxyDelegate;
  let httpCalls: Array<{ operation: string; serviceName: string }>;

  beforeEach(() => {
    transport = new ControlledNamingTransport();
    httpCalls = [];
    const httpProxy = {
      registerService: async (serviceName: string) => {
        httpCalls.push({ operation: 'register', serviceName });
        return 'ok';
      },
      deregisterService: async (serviceName: string) => {
        httpCalls.push({ operation: 'deregister', serviceName });
        return 'ok';
      },
      ready: async () => {},
      _close: async () => {},
    };
    delegate = new NamingClientProxyDelegate({
      namespace: 'public',
      logger,
      grpcProxy: new GrpcNamingProxy({ transportClient: transport, logger }),
      httpProxy: httpProxy as any,
      transport,
      redoIntervalMs: 1000,
    });
    delegate.start();
  });

  afterEach(async () => {
    await delegate.close();
    transport.close();
  });

  function state(): any {
    return delegate['registry'].get(grouped);
  }

  it('[NAM-10][MIG-07] adds a second instance and publishes the complete set', async () => {
    const first = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'InstanceRequest');
    assert.strictEqual(transport.requests[0].message.type, 'registerInstance');
    transport.respond(0, ok());
    await first;

    const second = delegate.registerInstance(plain, instance('10.0.0.2'));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[1].message.instances.map((item: any) => item.ip),
      ['10.0.0.1', '10.0.0.2'],
    );
    transport.respond(1, ok());
    await second;

    assert.strictEqual(state().desired.size, 2);
    assert.strictEqual(state().registered, true);
    assert.strictEqual(state().serviceName, grouped);
    assert.strictEqual(state().baseServiceName, plain);
  });

  it('[NAM-11] deregisters one of two and keeps the other', async () => {
    const first = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await first;
    const second = delegate.registerInstance(plain, instance('10.0.0.2'));
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, ok());
    await second;

    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[2].message.instances.map((item: any) => item.ip),
      ['10.0.0.2'],
    );
    transport.respond(2, ok());
    await removal;

    assert.deepStrictEqual([...state().desired.keys()], ['10.0.0.2:8848']);
  });

  it('[NAM-12] replaces the same ip:port instead of adding it', async () => {
    const first = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await first;

    const repeated = delegate.registerInstance(
      plain,
      new Instance({
        ip: '10.0.0.1',
        port: 8848,
        weight: 5,
      }),
    );
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'InstanceRequest');
    assert.strictEqual(transport.requests[1].message.instance.weight, 5);
    transport.respond(1, ok());
    await repeated;

    assert.strictEqual(state().desired.size, 1);
    assert.strictEqual(state().desired.get('10.0.0.1:8848').weight, 5);
  });

  it('[NAM-74] preserves an explicit zero weight on the wire and in desired state', async () => {
    const registration = delegate.registerInstance(
      plain,
      new Instance({
        ip: '10.0.0.1',
        port: 8848,
        weight: 0,
      }),
    );
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'InstanceRequest');
    assert.strictEqual(transport.requests[0].message.instance.weight, 0);
    transport.respond(0, ok());
    await registration;

    assert.strictEqual(state().desired.get('10.0.0.1:8848').weight, 0);
  });

  it('[NAM-13] batch registration replaces the set and an empty batch clears it', async () => {
    const initial = delegate.batchRegisterInstance(plain, [
      instance('10.0.0.1'),
      instance('10.0.0.2'),
    ]);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'BatchInstanceRequest');
    assert.strictEqual(transport.requests[0].message.type, 'batchRegisterInstance');
    transport.respond(0, ok());
    await initial;
    assert.strictEqual(state().batched, true);

    const replace = delegate.batchRegisterInstance(plain, [instance('10.0.0.3')]);
    await waitUntil(() => transport.requests.length === 2);
    assert.deepStrictEqual(
      transport.requests[1].message.instances.map((item: any) => item.ip),
      ['10.0.0.3'],
    );
    transport.respond(1, ok());
    await replace;

    const clear = delegate.batchRegisterInstance(plain, []);
    await waitUntil(() => transport.requests.length === 3);
    assert.deepStrictEqual(transport.requests[2].message.instances, []);
    transport.respond(2, ok());
    await clear;

    assert.strictEqual(delegate['registry'].get(grouped), undefined);
  });

  it('[NAM-14] batch deregistration removes by ip:port and sends the rest', async () => {
    const initial = delegate.batchRegisterInstance(plain, [
      instance('10.0.0.1'),
      instance('10.0.0.2'),
      instance('10.0.0.3'),
    ]);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await initial;

    const removal = delegate.batchDeregisterInstance(plain, [instance('10.0.0.2')]);
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[1].message.instances.map((item: any) => item.ip),
      ['10.0.0.1', '10.0.0.3'],
    );
    transport.respond(1, ok());
    await removal;

    assert.deepStrictEqual([...state().desired.keys()], ['10.0.0.1:8848', '10.0.0.3:8848']);
  });

  it('[NAM-15] serializes concurrent calls and publishes the latest set', async () => {
    const first = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    const second = delegate.registerInstance(plain, instance('10.0.0.2'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 1, 'the second call waits for the first');

    transport.respond(0, ok());
    await first;
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[1].message.instances.map((item: any) => item.ip).sort(),
      ['10.0.0.1', '10.0.0.2'],
    );
    transport.respond(1, ok());
    await second;
    assert.strictEqual(state().desired.size, 2);
  });

  it('[NAM-15][NAM-22] sends a queued cancellation after registration intent becomes empty', async () => {
    transport.autoRespond = () => ok();
    await delegate.registerInstance(plain, instance('10.0.0.1'));
    transport.autoRespond = null;

    const registration = delegate.registerInstance(plain, instance('10.0.0.1'));
    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await registration;
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].message.type, 'deregisterInstance');
    transport.respond(0, ok());
    await removal;
    assert.strictEqual(state(), undefined);
  });

  it('[NAM-15][NAM-72] queued redo cannot discard an explicit cancellation after an unknown result', async () => {
    const registration = delegate.registerInstance(plain, instance('10.0.0.1'));
    const rejected = assert.rejects(() => registration, /unknown result/);
    await waitUntil(() => transport.requests.length === 1);
    delegate.redoService.tick();
    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    transport.fail(0, new NacosTimeoutError('unknown result'));
    await rejected;

    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.type, 'deregisterInstance');
    transport.respond(1, ok());
    await removal;
    assert.strictEqual(state(), undefined);
  });

  it('[NAM-15][NAM-26] confirms a successful publication even when a newer removal is pending', async () => {
    const registration = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    const rejected = assert.rejects(() => removal, /removal rejected/);
    transport.respond(0, ok());
    await registration;
    assert.strictEqual(state().registered, true);
    assert.strictEqual(state().dirty, true);
    assert.strictEqual(state().removal.size, 1);

    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, { resultCode: 500, message: 'removal rejected' });
    await rejected;
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.type, 'deregisterInstance');
    transport.respond(2, ok());
    await waitUntil(() => state() === undefined);
  });

  it('[NAM-33] confirms an empty publication without clearing a newer registration intent', async () => {
    transport.autoRespond = () => ok();
    await delegate.registerInstance(plain, instance('10.0.0.1'));
    transport.autoRespond = null;
    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    const registration = delegate.registerInstance(plain, instance('10.0.0.2'));
    const rejected = assert.rejects(() => registration, /registration rejected/);
    transport.respond(0, ok());
    await removal;
    assert.strictEqual(state().registered, false);
    assert.strictEqual(state().dirty, true);
    assert.deepStrictEqual([...state().desired.keys()], ['10.0.0.2:8848']);

    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, { resultCode: 500, message: 'registration rejected' });
    await rejected;
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.type, 'registerInstance');
    assert.strictEqual(transport.requests[2].message.instance.ip, '10.0.0.2');
    transport.respond(2, ok());
    await waitUntil(() => state().registered && !state().dirty);
  });

  it('[NAM-15][NAM-33] a complete single publication confirms prior member removals', async () => {
    transport.autoRespond = () => ok();
    await delegate.registerInstance(plain, instance('10.0.0.1'));
    transport.autoRespond = null;
    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    const rejected = assert.rejects(() => removal, /removal rejected/);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, { resultCode: 500, message: 'removal rejected' });
    await rejected;

    const registration = delegate.registerInstance(plain, instance('10.0.0.2'));
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, ok());
    await registration;
    assert.strictEqual(state().removal.size, 0);
    assert.strictEqual(state().dirty, false);
    assert.deepStrictEqual([...state().desired.keys()], ['10.0.0.2:8848']);
  });

  it('[NAM-18][NAM-60] keeps the intent after a typed rejection and redo retries', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, { resultCode: 500, errorCode: 500, message: 'rejected' });
    await assert.rejects(() => call, /rejected/);

    assert.strictEqual(state().registered, false);
    assert.strictEqual(state().dirty, true);
    assert.strictEqual(state().desired.size, 1);

    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.type, 'registerInstance');
    transport.respond(1, ok());
    await waitUntil(() => state().registered === true);
    assert.strictEqual(state().dirty, false);
  });

  it('[NAM-19] does not redo while disconnected and registers on the new epoch', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.disconnect();
    transport.fail(0, new NacosConnectionError('connection lost'));
    await assert.rejects(() => call, /connection lost/);

    delegate.redoService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 1, 'no request while disconnected');

    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, ok());
    await waitUntil(() => state().registered === true);
    assert.strictEqual(state().epoch, transport.epoch);
  });

  it('[NAM-25][NAM-26] preserves the confirmation and retries remote removal', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await call;

    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.type, 'deregisterInstance');
    transport.respond(1, { resultCode: 500, errorCode: 500, message: 'rejected' });
    await assert.rejects(() => removal, /rejected/);

    assert.strictEqual(state().desired.size, 0);
    assert.strictEqual(state().registered, true, 'the confirmation is preserved');
    assert.strictEqual(state().removal.size, 1);

    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.type, 'deregisterInstance');
    transport.respond(2, ok());
    await waitUntil(() => delegate['registry'].get(grouped) === undefined);
  });

  it('[NAM-27][NAM-72] ignores a late response from the old epoch', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await call;

    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 2);
    transport.disconnect();
    transport.respond(1, ok());
    await removal;

    assert.strictEqual(state().registered, false, 'the connection change reset confirmation');
    assert.strictEqual(state().desired.size, 0);

    delegate.redoService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 2, 'nothing is sent while disconnected');

    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => delegate['registry'].get(grouped) === undefined);
    assert.strictEqual(transport.requests.length, 2, 'an empty set is removed locally');
  });

  it('[NAM-28] after a batch removal and reconnect only the remaining member returns', async () => {
    const initial = delegate.batchRegisterInstance(plain, [
      instance('10.0.0.1'),
      instance('10.0.0.2'),
    ]);
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await initial;

    const removal = delegate.batchDeregisterInstance(plain, [instance('10.0.0.1')]);
    await waitUntil(() => transport.requests.length === 2);
    transport.respond(1, { resultCode: 500, errorCode: 500, message: 'rejected' });
    await assert.rejects(() => removal, /rejected/);

    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[2].message.instances.map((item: any) => item.ip),
      ['10.0.0.2'],
    );
    transport.respond(2, ok());
    await waitUntil(() => state().registered === true);
  });

  it('[NAM-33] registering again during a pending removal keeps it registered', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await call;

    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 2);
    const reRegister = delegate.registerInstance(plain, instance('10.0.0.1'));
    transport.respond(1, ok());
    await removal;

    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].message.type, 'registerInstance');
    transport.respond(2, ok());
    await reRegister;
    assert.strictEqual(state().desired.size, 1);
    assert.strictEqual(state().registered, true);
  });

  it('[NAM-59] rejects invalid arguments before recording intent or sending', async () => {
    const invalid = [
      () => delegate.registerInstance('', instance('10.0.0.1')),
      () => delegate.registerInstance(plain, { ip: '', port: 8848 } as any),
      () => delegate.registerInstance(plain, { ip: '10.0.0.1', port: 0 } as any),
      () => delegate.registerInstance(plain, { ip: '10.0.0.1', port: 70000 } as any),
      () => delegate.registerInstance(plain, instance('10.0.0.1'), ''),
      () => delegate.batchRegisterInstance(plain, 'not-an-array' as any),
      () => delegate.batchDeregisterInstance(plain, []),
      () =>
        delegate.batchRegisterInstance(plain, [{ ip: '10.0.0.1', port: 8848, ephemeral: false }]),
    ];
    for (const run of invalid) {
      await assert.rejects(() => run(), NacosValidationError);
    }
    assert.strictEqual(transport.requests.length, 0);
    assert.deepStrictEqual(delegate['registry'].all(), []);
    assert.strictEqual(httpCalls.length, 0);
  });

  it('[NAM-51] ignores a late successful response from the old connection', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.disconnect();
    transport.respond(0, ok());
    await call;

    assert.strictEqual(state().registered, false, 'the old epoch cannot confirm the record');
    assert.strictEqual(state().desired.size, 1);

    delegate.redoService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 1, 'no redo while disconnected');

    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].message.type, 'registerInstance');
    transport.respond(1, ok());
    await waitUntil(() => state().registered === true);
  });

  it('[NAM-58] close sends no deregister request', async () => {
    const call = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await call;

    await delegate.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(transport.requests.length, 1, 'close must not deregister');
  });

  it('[NAM-61] automatic batch publication stays batched through shrink and reconnect', async () => {
    transport.autoRespond = () => ok();
    await delegate.registerInstance(plain, instance('10.0.0.1'));
    await delegate.registerInstance(plain, instance('10.0.0.2'));
    assert.strictEqual(state().batched, true);
    transport.autoRespond = null;

    const removal = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    const rejected = assert.rejects(() => removal, /removal rejected/);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[0].message.instances.map((item: any) => item.ip),
      ['10.0.0.2'],
    );
    transport.respond(0, { resultCode: 500, message: 'removal rejected' });
    await rejected;
    transport.disconnect();
    transport.connect();
    delegate.redoService.tick();
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'BatchInstanceRequest');
    transport.respond(1, ok());
    await waitUntil(() => state().registered && !state().dirty);

    const clear = delegate.deregisterInstance(plain, instance('10.0.0.2'));
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(transport.requests[2].message.instances, []);
    transport.respond(2, ok());
    await clear;
    assert.strictEqual(state(), undefined);
  });

  it('[NAM-61] single to multiple to one to empty uses the documented request types', async () => {
    const first = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'InstanceRequest');
    transport.respond(0, ok());
    await first;

    const second = delegate.registerInstance(plain, instance('10.0.0.2'));
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'BatchInstanceRequest');
    transport.respond(1, ok());
    await second;

    const removeFirst = delegate.deregisterInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 3);
    assert.strictEqual(transport.requests[2].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[2].message.instances.map((item: any) => item.ip),
      ['10.0.0.2'],
    );
    transport.respond(2, ok());
    await removeFirst;

    const removeLast = delegate.deregisterInstance(plain, instance('10.0.0.2'));
    await waitUntil(() => transport.requests.length === 4);
    assert.strictEqual(transport.requests[3].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(transport.requests[3].message.instances, []);
    transport.respond(3, ok());
    await removeLast;

    assert.strictEqual(delegate['registry'].get(grouped), undefined);
  });

  it('[NAM-76] strips a matching group prefix from the nested instance service name', async () => {
    const nested = new Instance({
      ip: '10.0.0.1',
      port: 8848,
      serviceName: grouped,
    });
    const registration = delegate.registerInstance(plain, nested);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'InstanceRequest');
    assert.strictEqual(transport.requests[0].message.instance.serviceName, plain);
    transport.respond(0, ok());
    await registration;
    assert.strictEqual(nested.serviceName, grouped, 'the caller instance is not mutated');
  });

  it('[NAM-76] rejects a nested instance service name whose group prefix does not match', async () => {
    transport.autoRespond = () => ok();
    const mismatched = (ip: string, groupName = 'OTHER_GROUP') =>
      new Instance({
        ip,
        port: 8848,
        serviceName: `${groupName}@@${plain}`,
      });
    const invalid = [
      () => delegate.registerInstance(plain, mismatched('10.0.0.1')),
      () => delegate.deregisterInstance(plain, mismatched('10.0.0.1')),
      () => delegate.batchRegisterInstance(plain, [mismatched('10.0.0.1')]),
      () => delegate.batchDeregisterInstance(plain, [mismatched('10.0.0.1')]),
      () => delegate.registerInstance(plain, mismatched('10.0.0.1', 'unit.life')),
    ];
    for (const run of invalid) {
      await assert.rejects(
        () => run(),
        (error: Error) => {
          assert(error instanceof NacosValidationError);
          assert.match(error.message, /wrong group name prefix of instance service name/);
          assert.match(error.message, /it should be: DEFAULT_GROUP/);
          return true;
        },
      );
    }
    assert.strictEqual(transport.requests.length, 0);
    assert.deepStrictEqual(delegate['registry'].all(), []);
    assert.strictEqual(httpCalls.length, 0);
  });

  it('[NAM-76] sends the plain service name when the last instance is deregistered', async () => {
    const first = delegate.registerInstance(plain, instance('10.0.0.1'));
    await waitUntil(() => transport.requests.length === 1);
    transport.respond(0, ok());
    await first;

    const removal = delegate.deregisterInstance(
      plain,
      new Instance({ ip: '10.0.0.1', port: 8848, serviceName: grouped }),
    );
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'InstanceRequest');
    assert.strictEqual(transport.requests[1].message.type, 'deregisterInstance');
    assert.strictEqual(transport.requests[1].message.instance.serviceName, plain);
    transport.respond(1, ok());
    await removal;
  });

  it('[NAM-76] strips matching prefixes from batch register and deregister instances', async () => {
    const nested = (ip: string) => new Instance({ ip, port: 8848, serviceName: grouped });
    const registration = delegate.batchRegisterInstance(plain, [
      nested('10.0.0.1'),
      nested('10.0.0.2'),
    ]);
    await waitUntil(() => transport.requests.length === 1);
    assert.strictEqual(transport.requests[0].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[0].message.instances.map((item: any) => item.serviceName),
      [plain, plain],
    );
    transport.respond(0, ok());
    await registration;

    const deregistration = delegate.batchDeregisterInstance(plain, [nested('10.0.0.1')]);
    await waitUntil(() => transport.requests.length === 2);
    assert.strictEqual(transport.requests[1].type, 'BatchInstanceRequest');
    assert.deepStrictEqual(
      transport.requests[1].message.instances.map((item: any) => item.ip),
      ['10.0.0.2'],
    );
    assert.deepStrictEqual(
      transport.requests[1].message.instances.map((item: any) => item.serviceName),
      [plain],
    );
    transport.respond(1, ok());
    await deregistration;
  });

  const inputForms = [
    {
      label: 'plain',
      serviceName: (svc: string) => svc,
      wireServiceName: (svc: string) => svc,
    },
    {
      label: 'absent',
      serviceName: (_svc: string) => undefined,
      wireServiceName: (_svc: string) => '',
    },
    {
      label: 'prefixed',
      serviceName: (svc: string) => `DEFAULT_GROUP@@${svc}`,
      wireServiceName: (svc: string) => svc,
    },
  ];

  it('[NAM-76] keeps an SDK-owned copy for reconnect redo and removal', async () => {
    for (const form of inputForms) {
      const svc = `unit.copy.single.${form.label}`;
      const key = `DEFAULT_GROUP@@${svc}`;
      const caller = new Instance({
        ip: '10.0.0.1',
        port: 8080,
        serviceName: form.serviceName(svc),
        metadata: { version: '1' },
      });
      const before = transport.requests.length;
      const registration = delegate.registerInstance(svc, caller);
      await waitUntil(() => transport.requests.length === before + 1);
      assert.strictEqual(
        transport.requests[before].message.instance.serviceName,
        form.wireServiceName(svc),
      );
      transport.respond(before, ok());
      await registration;

      caller.ip = '10.0.0.99';
      caller.port = 9090;
      caller.serviceName = `OTHER@@${svc}`;
      caller.metadata.version = '2';

      transport.disconnect();
      transport.connect();
      delegate.redoService.tick();
      await waitUntil(() => transport.requests.length === before + 2);
      const replay = transport.requests[before + 1].message.instance;
      assert.strictEqual(replay.ip, '10.0.0.1', `${form.label}: replay keeps the original ip`);
      assert.strictEqual(replay.port, 8080, `${form.label}: replay keeps the original port`);
      assert.strictEqual(
        replay.serviceName,
        form.wireServiceName(svc),
        `${form.label}: replay keeps the validated service name`,
      );
      assert.deepStrictEqual(
        replay.metadata,
        { version: '1' },
        `${form.label}: replay keeps the copied metadata`,
      );
      transport.respond(before + 1, ok());
      await waitUntil(() => delegate['registry'].get(key)?.registered === true);

      const removal = delegate.deregisterInstance(
        svc,
        new Instance({
          ip: '10.0.0.1',
          port: 8080,
          serviceName: form.serviceName(svc),
        }),
      );
      await waitUntil(() => transport.requests.length === before + 3);
      const removed = transport.requests[before + 2].message.instance;
      assert.strictEqual(transport.requests[before + 2].message.type, 'deregisterInstance');
      assert.strictEqual(removed.ip, '10.0.0.1', `${form.label}: removal uses the original ip`);
      assert.strictEqual(removed.port, 8080, `${form.label}: removal uses the original port`);
      assert.strictEqual(
        removed.serviceName,
        form.wireServiceName(svc),
        `${form.label}: removal uses the validated service name`,
      );
      transport.respond(before + 2, ok());
      await removal;
      assert.strictEqual(delegate['registry'].get(key), undefined);
    }
  });

  it('[NAM-76] keeps SDK-owned copies for batch register redo and removal', async () => {
    for (const form of inputForms) {
      const svc = `unit.copy.batch.${form.label}`;
      const key = `DEFAULT_GROUP@@${svc}`;
      const first = new Instance({
        ip: '10.0.0.1',
        port: 8080,
        serviceName: form.serviceName(svc),
        metadata: { version: '1' },
      });
      const second = new Instance({
        ip: '10.0.0.2',
        port: 8080,
        serviceName: form.serviceName(svc),
        metadata: { version: '1' },
      });
      const before = transport.requests.length;
      const registration = delegate.batchRegisterInstance(svc, [first, second]);
      await waitUntil(() => transport.requests.length === before + 1);
      assert.deepStrictEqual(
        transport.requests[before].message.instances.map((item: any) => item.serviceName),
        [form.wireServiceName(svc), form.wireServiceName(svc)],
      );
      transport.respond(before, ok());
      await registration;

      for (const caller of [first, second]) {
        caller.ip = `${caller.ip}.99`;
        caller.port = 9090;
        caller.serviceName = `OTHER@@${svc}`;
        caller.metadata.version = '2';
      }

      transport.disconnect();
      transport.connect();
      delegate.redoService.tick();
      await waitUntil(() => transport.requests.length === before + 2);
      const replay = transport.requests[before + 1].message.instances;
      assert.deepStrictEqual(
        replay.map((item: any) => [item.ip, item.port, item.serviceName, item.metadata.version]),
        [
          ['10.0.0.1', 8080, form.wireServiceName(svc), '1'],
          ['10.0.0.2', 8080, form.wireServiceName(svc), '1'],
        ],
        `${form.label}: batch replay keeps the original copies`,
      );
      transport.respond(before + 1, ok());
      await waitUntil(() => delegate['registry'].get(key)?.registered === true);

      const removal = delegate.batchDeregisterInstance(svc, [
        new Instance({
          ip: '10.0.0.1',
          port: 8080,
          serviceName: form.serviceName(svc),
        }),
      ]);
      await waitUntil(() => transport.requests.length === before + 3);
      const remaining = transport.requests[before + 2].message.instances;
      assert.deepStrictEqual(
        remaining.map((item: any) => [item.ip, item.port, item.serviceName, item.metadata.version]),
        [['10.0.0.2', 8080, form.wireServiceName(svc), '1']],
        `${form.label}: removal publishes the stored copy`,
      );
      transport.respond(before + 2, ok());
      await removal;

      const clear = delegate.batchDeregisterInstance(svc, [
        new Instance({
          ip: '10.0.0.2',
          port: 8080,
          serviceName: form.serviceName(svc),
        }),
      ]);
      await waitUntil(() => transport.requests.length === before + 4);
      assert.deepStrictEqual(transport.requests[before + 3].message.instances, []);
      transport.respond(before + 3, ok());
      await clear;
      assert.strictEqual(delegate['registry'].get(key), undefined);
    }
  });
});
