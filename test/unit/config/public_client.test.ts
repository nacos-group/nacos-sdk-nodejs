/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mm from 'mm';
import { NacosConfigClient } from '../../../packages/client/src';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';

interface Registration {
  dataId: string;
  group: string;
}

class ControlledWorker extends EventEmitter {
  calls: { method: string; args: unknown[] }[] = [];
  listener: ((content: string | null) => void) | undefined;
  failure: Error | undefined;
  closeCalls = 0;
  isClusterClientLeader = false;

  ready(callback: () => void): void {
    queueMicrotask(callback);
  }

  async getConfig(...args: unknown[]): Promise<string> {
    this.calls.push({ method: 'getConfig', args });
    if (this.failure) {
      throw this.failure;
    }
    return 'configured-value';
  }

  async publishSingle(...args: unknown[]): Promise<boolean> {
    this.calls.push({ method: 'publishSingle', args });
    return true;
  }

  async publishConfigCas(...args: unknown[]): Promise<boolean> {
    this.calls.push({ method: 'publishConfigCas', args });
    return false;
  }

  async remove(...args: unknown[]): Promise<boolean> {
    this.calls.push({ method: 'remove', args });
    return true;
  }

  subscribe(registration: Registration, listener: (content: string | null) => void): void {
    this.calls.push({ method: 'subscribe', args: [registration, listener] });
    this.listener = listener;
  }

  unSubscribe(registration: Registration, listener: (content: string | null) => void): void {
    this.calls.push({ method: 'unSubscribe', args: [registration, listener] });
    if (this.listener === listener) {
      this.listener = undefined;
    }
  }

  addConfigFilter(filter: unknown): void {
    this.calls.push({ method: 'addConfigFilter', args: [filter] });
  }

  async close(): Promise<void> {
    this.closeCalls++;
    this.listener = undefined;
  }
}

function createClient(worker: ControlledWorker): NacosConfigClient {
  const options = {
    serverAddr: '127.0.0.1:8848',
    cluster: () => ({ create: () => worker }),
  };
  return new NacosConfigClient(options);
}

class DirectConfigClient extends NacosConfigClient {
  static instance: ControlledWorker | undefined;

  protected get DataClient(): any {
    const owner = DirectConfigClient;
    return class extends ControlledWorker {
      constructor() {
        super();
        owner.instance = this;
      }
    };
  }
}

describe('public config client', () => {
  it('PKG-01: preserves the superclass worker through construction, ready and close', async () => {
    const worker = new ControlledWorker();
    const client = createClient(worker);
    try {
      await client.ready();
      const readyError = await new Promise<Error | null>((resolve) => client.ready(resolve));
      assert.equal(readyError, null);
      assert.equal(client.isReady, true);
      assert.equal(client.isClusterClientLeader, false);
      const event = client.await('value');
      client.emit('value', 'payload');
      assert.equal(await event, 'payload');
      const first = client.awaitFirst(['value', 'failure']);
      client.emit('value', 'first-payload');
      assert.deepEqual(await first, { event: 'value', args: ['first-payload'] });
      const options = { unit: 'unit-a' };
      assert.equal(await client.getConfig('data', 'group', options), 'configured-value');
      assert.equal(await client.publishSingle('data', 'group', 'new-value', options), true);
      assert.equal(
        await client.publishConfigCas('data', 'group', 'new-value', 'md5', options),
        false,
      );
      assert.equal(await client.remove('data', 'group', options), true);
      const filter = { name: 'delegated', order: 1 };
      client.addConfigFilter(filter);
      assert.deepEqual(worker.calls, [
        { method: 'getConfig', args: ['data', 'group', options] },
        { method: 'publishSingle', args: ['data', 'group', 'new-value', options] },
        { method: 'publishConfigCas', args: ['data', 'group', 'new-value', 'md5', options] },
        { method: 'remove', args: ['data', 'group', options] },
        { method: 'addConfigFilter', args: [filter] },
      ]);
    } finally {
      await client.close();
    }
    assert.equal(worker.closeCalls, 1);
  });

  it('PKG-01: delegates subscriptions with unchanged registrations and callback order', async () => {
    const worker = new ControlledWorker();
    const client = createClient(worker);
    const registration = { dataId: 'data', group: 'group' };
    const deliveries: (string | null)[] = [];
    const listener = (content: string | null): void => {
      deliveries.push(content);
    };
    try {
      await client.ready();
      assert.equal(client.subscribe(registration, listener), client);
      assert(worker.listener);
      worker.listener('first');
      worker.listener('second');
      assert.equal(client.unSubscribe(registration, listener), client);
      assert.equal(worker.listener, undefined);
      assert.deepEqual(deliveries, ['first', 'second']);
      assert.deepEqual(worker.calls, [
        { method: 'subscribe', args: [registration, listener] },
        { method: 'unSubscribe', args: [registration, listener] },
      ]);
    } finally {
      await client.close();
    }
    assert.equal(worker.listener, undefined);
  });

  it('HTTP-02: validates parameters before delegation and preserves worker failures', async () => {
    const worker = new ControlledWorker();
    const client = createClient(worker);
    try {
      await client.ready();
      await assert.rejects(client.getConfig('', 'group'), /\[dataId\]/);
      assert.throws(() => client.subscribe({ dataId: 'data', group: '' }, () => {}), /\[group\]/);
      assert.deepEqual(worker.calls, []);
      const failure = new Error('controlled worker failure');
      worker.failure = failure;
      await assert.rejects(client.getConfig('data', 'group'), (error) => error === failure);
      assert.deepEqual(worker.calls, [{ method: 'getConfig', args: ['data', 'group', undefined] }]);
    } finally {
      await client.close();
    }
  });

  it('PKG-02: creates DataClient directly when options.cluster is absent', async () => {
    DirectConfigClient.instance = undefined;
    const client = new DirectConfigClient({
      serverAddr: '127.0.0.1:8848',
      namespace: 'unit-namespace',
    });
    try {
      await client.ready();
      assert.equal(client.isReady, true);
      const worker = DirectConfigClient.instance as ControlledWorker | undefined;
      assert.ok(worker, 'the direct DataClient should be constructed');
      assert.equal((client as any)._client, worker, 'the direct DataClient is the runtime');
      assert.equal(await client.getConfig('data', 'group'), 'configured-value');
      assert.deepEqual(worker!.calls, [
        { method: 'getConfig', args: ['data', 'group', undefined] },
      ]);
    } finally {
      await client.close();
    }
    assert.equal((DirectConfigClient.instance as unknown as ControlledWorker).closeCalls, 1);
  });

  it('ISO-06: shares through cluster only on explicit options.cluster, scoped by address, namespace and username', async () => {
    const worker = new ControlledWorker();
    const clusterCalls: Array<{ clientClass: unknown; options: { name?: string } }> = [];
    const cluster = (clientClass: unknown, options: { name?: string }) => {
      clusterCalls.push({ clientClass, options });
      return { create: () => worker };
    };
    const client = new NacosConfigClient({
      serverAddr: '10.0.0.1:8848',
      namespace: 'ns-a',
      username: 'alice',
      cluster: cluster as any,
    });
    try {
      await client.ready();
      assert.equal(clusterCalls.length, 1, 'the cluster wrapper is opt-in');
      const name = clusterCalls[0].options.name || '';
      assert.ok(name.includes('10.0.0.1:8848'), `cluster name should include the address: ${name}`);
      assert.ok(name.includes('ns-a'), `cluster name should include the namespace: ${name}`);
      assert.ok(name.includes('alice'), `cluster name should include the username: ${name}`);
      assert.equal(client.isClusterClientLeader, false);
    } finally {
      await client.close();
    }
  });

  it('AUTH-04: rejects ready when the server rejects credentials', async () => {
    mm(RpcClient.prototype, 'connect', async () => {
      throw new NacosAuthError('credentials rejected');
    });
    const client = new NacosConfigClient({ serverAddr: '127.0.0.1:8848' });
    client.on('error', () => {
      /* the rejection is asserted through ready() */
    });
    try {
      await assert.rejects(client.ready(), (error: unknown) => error instanceof NacosAuthError);
    } finally {
      await client.close();
      mm.restore();
    }
  });

  it('AUTH-06: a startup auth rejection is not masked by the local snapshot', async () => {
    mm(RpcClient.prototype, 'connect', async function (this: RpcClient) {
      const error = new NacosAuthError('credentials rejected');
      this.close(error);
      throw error;
    });
    const client = new NacosConfigClient({ serverAddr: '127.0.0.1:8848' });
    client.on('error', () => {
      /* the rejection is asserted through ready() and getConfig() */
    });
    try {
      await assert.rejects(client.ready(), (error: unknown) => error instanceof NacosAuthError);
      const data = (client as any)._client;
      mm(data.snapshot, 'get', async () => 'stale-value');
      await assert.rejects(
        client.getConfig('data', 'group'),
        (error: unknown) => error instanceof NacosAuthError,
      );
    } finally {
      await client.close();
      mm.restore();
    }
  });

  it('LC-04: resolves ready, emits the error and serves the snapshot when the server is unreachable', async () => {
    mm(RpcClient.prototype, 'connect', async () => {
      throw new NacosConnectionError('server unreachable');
    });
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-lc04-'));
    const client = new NacosConfigClient({ serverAddr: '127.0.0.1:8848', cacheDir });
    const errors: Error[] = [];
    const localReads: Array<{ dataId: string; group: string; namespace: string; source: string }> =
      [];
    client.on('error', (error: Error) => errors.push(error));
    client.on(
      'localRead',
      (info: { dataId: string; group: string; namespace: string; source: string }) =>
        localReads.push(info),
    );
    try {
      const dataClient = (client as any)._client;
      const transport = dataClient._grpcTransportClient;
      mm(transport, 'request', async () => {
        throw new NacosConnectionError('server unreachable');
      });
      mm(transport, 'isConnected', () => false);
      const key = dataClient._getSnapshotKey('snapshot-data-id', 'DEFAULT_GROUP');
      const snapshotFile = path.join(cacheDir, 'snapshot', key);
      await fs.mkdir(path.dirname(snapshotFile), { recursive: true });
      await fs.writeFile(snapshotFile, 'snapshot-value');

      await client.ready();
      assert.equal(client.isReady, true);
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(
        errors.some((error) => error instanceof NacosConnectionError),
        `expected a connection error event, got: ${errors.map((error) => error.message).join(', ')}`,
      );

      assert.equal(await client.getConfig('snapshot-data-id', 'DEFAULT_GROUP'), 'snapshot-value');
      assert.deepEqual(localReads, [
        {
          dataId: 'snapshot-data-id',
          group: 'DEFAULT_GROUP',
          namespace: 'public',
          source: 'snapshot',
        },
      ]);

      const deliveries: Array<string | null> = [];
      await new Promise<void>((resolve) => {
        client.subscribe({ dataId: 'snapshot-data-id', group: 'DEFAULT_GROUP' }, (content) => {
          deliveries.push(content);
          resolve();
        });
      });
      assert.deepEqual(deliveries, ['snapshot-value']);
      assert.ok(localReads.length >= 2);
      assert.deepEqual(localReads[1], {
        dataId: 'snapshot-data-id',
        group: 'DEFAULT_GROUP',
        namespace: 'public',
        source: 'snapshot',
      });
    } finally {
      await client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
      mm.restore();
    }
  });

  it('[ISO-01][ISO-02][ISO-04][ISO-05] keeps two clients fully independent', async () => {
    mm(RpcClient.prototype, 'connect', async () => {
      /* each client owns an in-process runtime; no server is needed */
    });
    const first = new NacosConfigClient({
      serverAddr: '10.0.0.1:8848',
      namespace: 'ns-a',
      username: 'user-a',
      password: 'pass-a',
    });
    const second = new NacosConfigClient({
      serverAddr: '10.0.0.2:8848',
      namespace: 'ns-b',
      username: 'user-b',
      password: 'pass-b',
    });
    try {
      await Promise.all([first.ready(), second.ready()]);
      const firstData = (first as any)._client;
      const secondData = (second as any)._client;
      assert.notStrictEqual(firstData, secondData, 'clients must not share a DataClient');
      assert.notStrictEqual(
        firstData._grpcConnection,
        secondData._grpcConnection,
        'clients must not share a runtime',
      );
      assert.notStrictEqual(
        firstData._serverList,
        secondData._serverList,
        'clients must not share a server list',
      );
      assert.deepEqual(firstData._serverList.getServers(), ['10.0.0.1:8848']);
      assert.deepEqual(secondData._serverList.getServers(), ['10.0.0.2:8848']);
      assert.equal(firstData._commonOptions.namespace, 'ns-a');
      assert.equal(secondData._commonOptions.namespace, 'ns-b');
      assert.equal(firstData._commonOptions.username, 'user-a');
      assert.equal(secondData._commonOptions.username, 'user-b');

      await first.close();
      assert.equal(firstData._grpcConnection.state, 'SHUTDOWN');
      assert.notEqual(
        secondData._grpcConnection.state,
        'SHUTDOWN',
        'closing one client must not close the other',
      );
    } finally {
      await first.close();
      await second.close();
      mm.restore();
    }
  });
});
