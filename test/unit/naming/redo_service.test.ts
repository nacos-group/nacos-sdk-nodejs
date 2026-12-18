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
import {
  NamingRedoService,
  NamingRedoTarget,
} from '../../../packages/client/src/naming/redo_service';
import { NamingInstanceRegistry } from '../../../packages/client/src/naming/instance_registry';
import { NamingSubscriptionManager } from '../../../packages/client/src/naming/subscription_manager';
import { NamingClientProxyDelegate } from '../../../packages/client/src/naming/register_proxy_delegate';
import { GrpcNamingProxy } from '../../../packages/client/src/naming/grpc_proxy';
import { Instance } from '../../../packages/client/src/naming/instance';
import { Host } from '../../../packages/client/src/naming/interface';
import { ControlledNamingTransport } from '../../support/naming_controlled_transport';

const logger = { info() {}, debug() {}, warn() {}, error() {} };
const grouped = 'DEFAULT_GROUP@@unit.redo';
const plain = 'unit.redo';

function instance(ip: string): Instance {
  return new Instance({ ip, port: 8848 });
}

function ok(): any {
  return { resultCode: 200 };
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

describe('test/unit/naming/redo_service.test.ts', () => {
  describe('decisions and events', () => {
    let transport: ControlledNamingTransport;
    let registry: NamingInstanceRegistry;
    let subscriptions: NamingSubscriptionManager;
    let actions: string[];
    let errors: unknown[];
    let redo: NamingRedoService;

    function create(intervalMs?: number): void {
      transport = new ControlledNamingTransport();
      registry = new NamingInstanceRegistry();
      subscriptions = new NamingSubscriptionManager({
        transport,
        namespace: 'public',
        logger,
        onView: () => {},
        onError: (error) => errors.push(error),
      });
      actions = [];
      errors = [];
      const target: NamingRedoTarget = {
        applyInstance: async (state, action) => {
          actions.push(action);
          if (action === 'REMOVE') {
            registry.remove(state.serviceName);
            return;
          }
          state.registered = true;
          state.dirty = false;
        },
        applySubscription: async (_state, action) => {
          actions.push(`sub:${action}`);
        },
      };
      redo = new NamingRedoService({
        transport,
        registry,
        subscriptions,
        target,
        logger,
        intervalMs,
      });
      redo.on('error', (error) => errors.push(error));
    }

    afterEach(() => {
      if (redo) redo.close();
      if (subscriptions) subscriptions.close();
      if (transport) transport.close();
    });

    it('uses the 3000ms default interval', () => {
      create();
      assert.strictEqual(redo['intervalMs'], 3000);
    });

    it('[NAM-53] does nothing while disconnected and sends on a later tick', async () => {
      create(10);
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = false;
      transport.disconnect();
      redo.start();
      redo.tick();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepStrictEqual(actions, []);

      transport.connect();
      assert.deepStrictEqual(actions, [], 'connecting does not tick immediately (G-02)');
      await waitUntil(() => actions.includes('REGISTER'));
      assert.strictEqual(state.registered, true);
    });

    it('[NAM-52] keeps the timer after one failure and succeeds on a later run', async () => {
      create(10);
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = false;
      let failures = 0;
      redo['target'].applyInstance = async (targetState, action) => {
        actions.push(action);
        if (failures === 0) {
          failures += 1;
          throw new Error('redo failed once');
        }
        targetState.registered = true;
        targetState.dirty = false;
      };
      redo.start();
      await waitUntil(() => errors.length === 1);
      await waitUntil(() => actions.filter((action) => action === 'REGISTER').length >= 2);
      assert.strictEqual(state.registered, true);
    });

    it('[NAM-55] emits redoPending once and redoRestored after the last recovery', async () => {
      create(10);
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = true;
      state.dirty = false;
      const pending: any[] = [];
      let restored = 0;
      redo.on('redoPending', (info) => pending.push(info));
      redo.on('redoRestored', () => {
        restored += 1;
      });
      redo.start();

      transport.disconnect();
      assert.deepStrictEqual(pending, [{ instances: 1, subscriptions: 0 }]);
      transport.disconnect();
      assert.strictEqual(pending.length, 1, 'one pending event per outage');

      transport.connect();
      await waitUntil(() => restored === 1);
      assert.strictEqual(state.registered, true);
    });

    it('[NAM-57] close prevents a late redo callback', async () => {
      create(10);
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = false;
      let release!: () => void;
      redo['target'].applyInstance = async () => {
        actions.push('REGISTER');
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      redo.tick();
      await waitUntil(() => actions.length === 1);

      redo.close();
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.strictEqual(actions.length, 1, 'no further action after close');
      assert.strictEqual((redo as any).timer, null);
    });

    it('[t1] fires onReconnect from the real connected change event', () => {
      create(10);
      let reconnects = 0;
      transport.onReconnect(() => {
        reconnects += 1;
      });
      transport.disconnect();
      assert.strictEqual(reconnects, 0);
      transport.connect();
      assert.strictEqual(reconnects, 1);
    });

    it('removes an empty unconfirmed record locally', async () => {
      create(10);
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = false;
      state.desired.clear();
      state.removal.set('10.0.0.1:8848', instance('10.0.0.1'));
      transport.disconnect();
      transport.connect();
      redo.tick();
      await waitUntil(() => registry.get(grouped) === undefined);
      assert.deepStrictEqual(actions, ['REMOVE']);
    });

    it('[M3] recomputes the action after waiting behind a foreground task', async () => {
      create();
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = false;
      let release!: () => void;
      const blocker = state.queue.run(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      await waitUntil(() => typeof release === 'function');
      redo.tick();
      await waitUntil(() => state.redoQueued);

      // The application changes the intent while the redo task is still queued.
      state.desired.clear();
      state.registered = true;
      release();
      await blocker;
      await waitUntil(() => actions.length === 1);

      assert.deepStrictEqual(actions, ['UNREGISTER'], 'the stale REGISTER is not applied');
    });

    it('[M4] does not report a redo failure after close', async () => {
      create();
      const state = registry.register(grouped, 'DEFAULT_GROUP', instance('10.0.0.1'));
      state.registered = false;
      let started = false;
      let reject!: (error: Error) => void;
      redo['target'].applyInstance = () => {
        started = true;
        return new Promise<void>((_resolve, fail) => {
          reject = fail;
        });
      };
      redo.tick();
      await waitUntil(() => started);

      redo.close();
      reject(new Error('late failure'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepStrictEqual(errors, []);
    });
  });

  describe('[NAM-50][NAM-54] restores instances and subscriptions after reconnect', () => {
    let transport: ControlledNamingTransport;
    let delegate: NamingClientProxyDelegate;
    let pending: any[];
    let restored: number;

    beforeEach(() => {
      transport = new ControlledNamingTransport();
      pending = [];
      restored = 0;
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
        onError: () => {},
        onRedoPending: (info) => pending.push(info),
        onRedoRestored: () => {
          restored += 1;
        },
        // Drive recovery from the real connection events plus the timer, with no
        // manual tick, so the event chain is exercised end to end.
        redoIntervalMs: 10,
      });
      delegate.start();
    });

    afterEach(async () => {
      await delegate.close();
      transport.close();
    });

    it('restores the instance and the subscription, then delivers the change', async () => {
      const call = delegate.registerInstance(plain, instance('10.0.0.1'));
      await waitUntil(() => transport.requests.length === 1);
      transport.respond(0, ok());
      await call;

      const delivered: Host[][] = [];
      delegate.host.subscribe({ serviceName: grouped, clusters: '' }, (hosts) =>
        delivered.push(hosts),
      );
      await waitUntil(() => transport.requests.length === 2);
      assert.strictEqual(transport.requests[1].type, 'SubscribeServiceRequest');
      transport.respond(
        1,
        view(plain, [
          {
            ip: '10.0.0.1',
            port: 8848,
            weight: 1,
            healthy: true,
            enabled: true,
            clusterName: 'DEFAULT',
          },
        ]),
      );
      await waitUntil(() => delivered.length === 1);

      transport.disconnect();
      assert.deepStrictEqual(pending, [{ instances: 1, subscriptions: 1 }]);

      transport.connect();
      await waitUntil(
        () =>
          transport.requests.some(
            (request) => request.type === 'InstanceRequest' && !request.settled,
          ) &&
          transport.requests.some(
            (request) => request.type === 'SubscribeServiceRequest' && !request.settled,
          ),
      );
      const restoreInstance = transport.requests.find(
        (request) => request.type === 'InstanceRequest' && !request.settled,
      );
      const restoreSubscription = transport.requests.find(
        (request) => request.type === 'SubscribeServiceRequest' && !request.settled,
      );
      assert(restoreInstance, 'the instance is re-registered');
      assert(restoreSubscription, 'the subscription is restored');
      transport.respond(transport.requests.indexOf(restoreInstance), ok());
      transport.respond(
        transport.requests.indexOf(restoreSubscription),
        view(plain, [
          {
            ip: '10.0.0.9',
            port: 8848,
            weight: 1,
            healthy: true,
            enabled: true,
            clusterName: 'DEFAULT',
          },
        ]),
      );

      await waitUntil(() => restored === 1);
      await waitUntil(() =>
        delivered.some((hosts) => hosts.some((host) => host.ip === '10.0.0.9')),
      );
      assert.strictEqual(delegate['registry'].get(grouped)!.registered, true);
    });
  });
});
