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
import { NacosConfigClient } from '../../../packages/client/src';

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
      assert.deepEqual(worker.calls, [
        { method: 'getConfig', args: ['data', 'group', options] },
        { method: 'publishSingle', args: ['data', 'group', 'new-value', options] },
        { method: 'publishConfigCas', args: ['data', 'group', 'new-value', 'md5', options] },
        { method: 'remove', args: ['data', 'group', options] },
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
});
