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
  rawPayload,
} from '../../support/controlled_grpc_network';
import { NamingGrpcTestServer } from '../../support/naming_grpc_test_server';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const groupName = 'DEFAULT_GROUP';
const grouped = (name: string): string => `${groupName}@@${name}`;

function host(ip: string): Host {
  return { ip, port: 8848, weight: 1, healthy: true, enabled: true, clusterName: 'DEFAULT' };
}

function instance(ip: string): any {
  return { ip, port: 8848, weight: 1, healthy: true, enabled: true, clusterName: 'DEFAULT' };
}

async function waitUntil(check: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

function redirect301(request: any): ReturnType<typeof rawPayload> {
  return rawPayload('ErrorResponse', {
    requestId: request.body.requestId,
    resultCode: 500,
    errorCode: 301,
    message: 'connection changed',
  });
}

describe('test/unit/naming/connection_identity.test.ts', () => {
  let server: NamingGrpcTestServer;
  let network: ControlledGrpcNetwork;
  let client: NacosNamingClient;
  let connection: any;

  beforeEach(async () => {
    server = new NamingGrpcTestServer();
    network = new ControlledGrpcNetwork((request, target) => server.respond(request, target));
    const harness = await createPublicNamingClient(network, logger, { requestTimeout: 800 });
    client = harness.client;
    connection = harness.connection;
  });

  afterEach(async () => {
    await client.close();
  });

  function delegate(): any {
    return (client as any)._delegate;
  }

  it('[connection-identity] keeps a cold discovery retried onto the new connection', async () => {
    const name = 'unit.identity.cold';
    server.set(name, groupName, [host('10.0.0.1')]);
    let redirected = false;
    server.onRequest = (request, target) => {
      if (request.type === 'SubscribeServiceRequest' && target.index === 0 && !redirected) {
        redirected = true;
        return redirect301(request);
      }
      return undefined;
    };

    const hosts = await client.getAllInstances(name);
    assert.deepStrictEqual(
      hosts.map((item) => item.ip),
      ['10.0.0.1'],
    );
    assert.strictEqual(network.connections.length, 2);
    assert(server.subscribeRequests(1).some((item) => item.body.subscribe === true));
    const state = delegate().subscriptions.get(grouped(name));
    assert(state, 'the subscription record is retained');
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.acceptingPushes, true);
    assert.strictEqual(state.epoch, connection.epoch);
    assert.deepStrictEqual(
      (client as any)._hostReactor.getServiceInfoMap[grouped(name)].hosts.map(
        (item: Host) => item.ip,
      ),
      ['10.0.0.1'],
    );
  });

  it('[connection-identity] keeps a single registration retried onto the new connection', async () => {
    const name = 'unit.identity.single';
    let redirected = false;
    server.onRequest = (request, target) => {
      if (request.type === 'InstanceRequest' && target.index === 0 && !redirected) {
        redirected = true;
        return redirect301(request);
      }
      return undefined;
    };

    await client.registerInstance(name, instance('10.0.0.2'));
    assert.strictEqual(network.connections.length, 2);
    assert(
      server.requests.some(
        (item) =>
          item.type === 'InstanceRequest' &&
          item.connection === 1 &&
          item.body.type === 'registerInstance',
      ),
    );
    const state = delegate().registry.get(grouped(name));
    assert(state, 'the local registration record is retained');
    assert.strictEqual(state.registered, true, 'the retried registration is confirmed');
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.epoch, connection.epoch);
    assert.deepStrictEqual(
      server.hostsFor(name, groupName).map((item) => item.ip),
      ['10.0.0.2'],
    );
  });

  it('[connection-identity] keeps a batch registration retried onto the new connection', async () => {
    const name = 'unit.identity.batch';
    let redirected = false;
    server.onRequest = (request, target) => {
      if (request.type === 'BatchInstanceRequest' && target.index === 0 && !redirected) {
        redirected = true;
        return redirect301(request);
      }
      return undefined;
    };

    await client.batchRegisterInstance(name, [instance('10.0.0.3'), instance('10.0.0.4')]);
    assert.strictEqual(network.connections.length, 2);
    assert(
      server.requests.some((item) => item.type === 'BatchInstanceRequest' && item.connection === 1),
    );
    const state = delegate().registry.get(grouped(name));
    assert(state, 'the local batch record is retained');
    assert.strictEqual(state.batched, true);
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.epoch, connection.epoch);
    assert.deepStrictEqual(
      server
        .hostsFor(name, groupName)
        .map((item) => item.ip)
        .sort(),
      ['10.0.0.3', '10.0.0.4'],
    );
  });

  it('[connection-identity] redoes a failed removal after a retried registration', async () => {
    const name = 'unit.identity.remove';
    let redirected = false;
    let rejectDeregister = true;
    server.onRequest = (request, target) => {
      if (request.type === 'InstanceRequest' && target.index === 0 && !redirected) {
        redirected = true;
        return redirect301(request);
      }
      if (
        request.type === 'InstanceRequest' &&
        request.body.type === 'deregisterInstance' &&
        rejectDeregister
      ) {
        return rawPayload('InstanceResponse', {
          requestId: request.body.requestId,
          resultCode: 500,
          errorCode: 500,
          message: 'removal rejected',
        });
      }
      return undefined;
    };

    await client.registerInstance(name, instance('10.0.0.5'));
    const state = delegate().registry.get(grouped(name));
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.epoch, connection.epoch);
    const epochAfterRegister = connection.epoch;

    await assert.rejects(
      () => client.deregisterInstance(name, instance('10.0.0.5')),
      /removal rejected/,
    );
    assert.strictEqual(delegate().registry.get(grouped(name)), state);
    assert.strictEqual(state.registered, true, 'the failed removal keeps the server confirmation');
    assert.strictEqual(state.dirty, true);
    assert.strictEqual(state.epoch, epochAfterRegister);
    assert.deepStrictEqual(
      server.hostsFor(name, groupName).map((item) => item.ip),
      ['10.0.0.5'],
      'the rejected removal left the instance published',
    );

    rejectDeregister = false;
    const deregistersBefore = server.requests.filter(
      (item) => item.type === 'InstanceRequest' && item.body.type === 'deregisterInstance',
    ).length;
    delegate().redoService.tick();
    await waitUntil(() => !delegate().registry.get(grouped(name)));
    assert(
      server.requests.filter(
        (item) => item.type === 'InstanceRequest' && item.body.type === 'deregisterInstance',
      ).length > deregistersBefore,
      'redo retried the remote removal',
    );
    assert.strictEqual(connection.epoch, epochAfterRegister);
    assert.deepStrictEqual(server.hostsFor(name, groupName), []);
  });

  it('[connection-identity] a late 301 does not disconnect or close the healthy replacement', async () => {
    const name = 'unit.identity.late-301';
    let release!: () => void;
    server.onRequest = (request, target) => {
      if (request.type === 'InstanceRequest' && target.index === 0) {
        return new Promise((resolve) => {
          release = () => resolve(redirect301(request));
        });
      }
      return undefined;
    };
    const disconnects: number[] = [];
    connection.on('disconnected', () => disconnects.push(connection.epoch));

    const registration = client.registerInstance(name, instance('10.0.0.10'));
    await waitUntil(() => !!release);
    network.connections[0].channel.stream.emit('end');
    await waitUntil(() => network.connections.length === 2 && connection.state === 'RUNNING');
    assert.strictEqual(connection.epoch, 3);
    const replacement = network.connections[1];
    release();
    await registration;

    assert.strictEqual(network.connections.length, 2, 'a late 301 must not create connection 2');
    assert.strictEqual(replacement.channel.closed, false, 'the healthy channel must stay open');
    assert.strictEqual(
      replacement.channel.stream.ended,
      false,
      'the healthy stream must stay open',
    );
    assert.deepStrictEqual(disconnects, [2], 'only the old stream end disconnects');
    assert.strictEqual(connection.epoch, 3);
    const state = delegate().registry.get(grouped(name));
    assert.strictEqual(state.registered, true, 'the foreground retry succeeds on connection 1');
    assert.strictEqual(state.epoch, 3);
    assert.strictEqual(state.dirty, false);
    assert(
      server.requests.some((item) => item.type === 'InstanceRequest' && item.connection === 1),
    );
  });

  it('[connection-identity] ignores a late registration response from the old connection', async () => {
    const name = 'unit.identity.late-register';
    let release!: () => void;
    let heldRequest: any;
    let heldOnOld = false;
    server.onRequest = (request, target) => {
      if (request.type === 'InstanceRequest' && target.index === 0 && !heldOnOld) {
        heldOnOld = true;
        heldRequest = request;
        return new Promise((resolve) => {
          release = () =>
            resolve(
              rawPayload('InstanceResponse', {
                requestId: request.body.requestId,
                resultCode: 200,
              }),
            );
        });
      }
      return undefined;
    };

    const registration = client.registerInstance(name, instance('10.0.0.6'));
    await waitUntil(() => !!release);
    network.connections[0].client.emit('disconnected', new Error('controlled reconnect'));
    await waitUntil(() => network.connections.length === 2 && connection.state === 'RUNNING');
    release();
    await registration;

    const state = delegate().registry.get(grouped(name));
    assert(state, 'the local record stays for redo');
    assert.strictEqual(state.registered, false, 'the old connection response is not confirmed');
    assert.notStrictEqual(state.epoch, connection.epoch);
    assert.strictEqual(state.dirty, true);
    assert.strictEqual(
      server.requests.filter((item) => item.type === 'InstanceRequest' && item.connection === 1)
        .length,
      0,
      'the late response does not trigger a new send by itself',
    );
    assert.strictEqual(heldRequest.type, 'InstanceRequest');

    delegate().redoService.tick();
    await waitUntil(() => state.registered);
    assert.strictEqual(state.epoch, connection.epoch);
    assert.strictEqual(state.dirty, false);
    assert(
      server.requests.some(
        (item) =>
          item.type === 'InstanceRequest' &&
          item.connection === 1 &&
          item.body.type === 'registerInstance',
      ),
      'redo sends the registration on the new connection',
    );
    assert.deepStrictEqual(
      server.hostsFor(name, groupName).map((item) => item.ip),
      ['10.0.0.6'],
    );
  });

  it('[connection-identity] ignores a late discovery response from the old connection', async () => {
    const name = 'unit.identity.late-discovery';
    server.set(name, groupName, [host('10.0.0.7')]);
    let release!: () => void;
    let heldOnOld = false;
    server.onRequest = (request, target) => {
      if (request.type === 'SubscribeServiceRequest' && target.index === 0 && !heldOnOld) {
        heldOnOld = true;
        return new Promise((resolve) => {
          release = () =>
            resolve(
              server.viewPayload(request.body.requestId, name, groupName, [host('10.0.0.9')]),
            );
        });
      }
      return undefined;
    };

    const discovery = client.getAllInstances(name);
    await waitUntil(() => !!release);
    network.connections[0].client.emit('disconnected', new Error('controlled reconnect'));
    await waitUntil(() => network.connections.length === 2 && connection.state === 'RUNNING');
    release();
    await assert.rejects(() => discovery, /no usable view/);

    assert.strictEqual(
      (client as any)._hostReactor.getServiceInfoMap[grouped(name)],
      undefined,
      'the late old connection view never enters the cache',
    );
    const state = delegate().subscriptions.get(grouped(name));
    assert(state, 'the wanted subscription record stays for redo');
    assert.strictEqual(state.registered, false);
    assert.strictEqual(state.wanted, true);

    delegate().redoService.tick();
    await waitUntil(() => server.subscribeRequests(1).some((item) => item.body.subscribe === true));
    const hosts = await client.getAllInstances(name);
    assert.deepStrictEqual(
      hosts.map((item) => item.ip),
      ['10.0.0.7'],
    );
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.epoch, connection.epoch);
    assert.deepStrictEqual(
      (client as any)._hostReactor.getServiceInfoMap[grouped(name)].hosts.map(
        (item: Host) => item.ip,
      ),
      ['10.0.0.7'],
    );
  });
});
