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
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mm from 'mm';
import {
  NacosConfigClient,
  NacosErrorCode,
  NacosValidationError,
} from '../../../packages/client/src';
import { DataClient } from '../../../packages/client/src/config/client';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';

const logger = { info() {}, debug() {}, warn() {}, error() {} };

function assertListenerValidationError(run: () => void): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof NacosValidationError);
    assert.strictEqual(error.code, NacosErrorCode.VALIDATION_ERROR);
    assert.match(error.message, /listener/);
    return true;
  });
}

class ControlledWorker extends EventEmitter {
  calls: unknown[] = [];

  ready(callback: () => void): void {
    queueMicrotask(callback);
  }

  subscribe(...args: unknown[]): void {
    this.calls.push(['subscribe', ...args]);
  }

  async close(): Promise<void> {
    this.calls.push(['close']);
  }
}

describe('config subscribe listener validation', () => {
  const invalidListeners = [undefined, null, 'not-a-listener', 123, {}, []] as any[];

  afterEach(mm.restore);

  it('CFG-81: public subscribe rejects invalid listeners before delegating to the worker', async () => {
    const worker = new ControlledWorker();
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      cluster: () => ({ create: () => worker }),
    });
    try {
      await client.ready();
      for (const listener of invalidListeners) {
        assertListenerValidationError(() =>
          client.subscribe({ dataId: 'data-id', group: 'DEFAULT_GROUP' }, listener),
        );
      }
      assert.deepStrictEqual(worker.calls, []);
    } finally {
      await client.close();
    }
  });

  it('CFG-81: DataClient gRPC subscribe rejects invalid listeners before creating pipeline state', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-config-listener-'));
    mm(RpcClient.prototype, 'connect', async () => {});
    const client = new DataClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'grpc',
      cacheDir,
      logger,
    });
    client.on('error', () => {
      /* background failures are covered by their own tests */
    });
    let requests = 0;
    try {
      await client.ready();
      mm((client as any)._grpcTransportClient, 'request', async () => {
        requests++;
        return { resultCode: 200 };
      });
      mm((client as any)._grpcTransportClient, 'isConnected', () => true);

      for (const listener of invalidListeners) {
        assertListenerValidationError(() =>
          client.subscribe({ dataId: 'data-id', group: 'DEFAULT_GROUP' }, listener),
        );
      }

      assert.strictEqual(requests, 0);
      const pipeline = (client as any)._pipeline;
      assert.strictEqual(pipeline._entries.size, 0);
      assert.strictEqual(pipeline._periodicTimer, null);
      assert.strictEqual(pipeline._fullSyncTimer, null);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('CFG-81: DataClient HTTP subscribe rejects invalid listeners before creating a worker', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-config-listener-http-'));
    const client = new DataClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'http',
      cacheDir,
      logger,
    });
    client.on('error', () => {
      /* background failures are covered by their own tests */
    });
    try {
      for (const listener of invalidListeners) {
        assertListenerValidationError(() =>
          client.subscribe({ dataId: 'data-id', group: 'DEFAULT_GROUP' }, listener),
        );
      }
      assert.strictEqual((client as any).clients.size, 0);
      assert.strictEqual((client as any)._closed, false);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });
});
