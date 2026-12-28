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

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mm from 'mm';
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { createDefaultConfiguration } from '../../support/config';

interface ManagerInternals {
  syncTimer: NodeJS.Timeout | null;
  syncResolve: (() => void) | null;
  isSync: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('test/unit/config/server_list_manager_timer.test.ts', () => {
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-config-timer-'));
  });

  afterEach(async () => {
    mm.restore();
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  it('LC-07: unrefs the endpoint refresh timer and cancels it on close', async () => {
    let requests = 0;
    const configuration = createDefaultConfiguration({
      endpoint: '127.0.0.1:8080',
      refreshInterval: 20,
      cacheDir,
      httpclient: {
        request: async () => {
          requests++;
          return { status: 200, data: '10.0.0.1\n' };
        },
      },
    });
    const manager = new ServerListManager({ configuration });
    const internals = manager as unknown as ManagerInternals;

    assert.ok(internals.syncTimer, 'endpoint mode should schedule a refresh timer');
    assert.equal(internals.syncTimer.hasRef(), false);

    manager.close();
    assert.equal(internals.syncTimer, null);
    assert.equal(internals.syncResolve, null);

    await delay(60);
    assert.equal(requests, 0);
    assert.equal(internals.isSync, false);
    manager.close();
  });

  it('LC-06: close during an in-flight endpoint fetch drops the result and leaves snapshots alone', async () => {
    let requestStarted = false;
    let resolveRequest: ((result: { status: number; data: string }) => void) | undefined;
    const configuration = createDefaultConfiguration({
      endpoint: '127.0.0.1:8080',
      refreshInterval: 1_000_000,
      cacheDir,
      httpclient: {
        request: () => {
          requestStarted = true;
          return new Promise((resolve) => {
            resolveRequest = resolve;
          });
        },
      },
    });
    const manager = new ServerListManager({ configuration });
    const snapshot = manager.snapshot;
    const store = new Map<string, string>();
    const key = manager.formatKey('close-unit');
    store.set(key, '["previous"]');
    const snapshotCalls: string[] = [];
    mm(snapshot, 'get', async (snapshotKey: string) => {
      snapshotCalls.push(`get:${snapshotKey}`);
      return store.get(snapshotKey) ?? null;
    });
    mm(snapshot, 'save', async (snapshotKey: string, value: string) => {
      snapshotCalls.push(`save:${snapshotKey}`);
      store.set(snapshotKey, value);
    });
    mm(snapshot, 'delete', async (snapshotKey: string) => {
      snapshotCalls.push(`delete:${snapshotKey}`);
      store.delete(snapshotKey);
    });
    const errors: Error[] = [];
    manager.on('error', (error: Error) => errors.push(error));

    const pending = manager.fetchServerList('close-unit');
    assert.equal(requestStarted, true);
    manager.close();
    resolveRequest!({ status: 200, data: '10.0.0.2\n' });

    assert.equal(await pending, null);
    assert.deepEqual(snapshotCalls, []);
    assert.equal(store.get(key), '["previous"]');
    assert.deepEqual(errors, []);
  });

  it('LC-06: close during snapshot save restores the previous server list snapshot', async () => {
    for (const previous of ['["previous"]', null] as const) {
      const key = path.join('server_list', 'save-unit');
      const store = new Map<string, string>();
      if (previous !== null) {
        store.set(key, previous);
      }
      let releaseSave: (() => void) | undefined;
      let saveStartedResolve: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        saveStartedResolve = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      const configuration = createDefaultConfiguration({
        endpoint: '127.0.0.1:8080',
        refreshInterval: 1_000_000,
        cacheDir,
        httpclient: {
          request: async () => ({ status: 200, data: '10.0.0.2\n' }),
        },
      });
      const manager = new ServerListManager({ configuration });
      const snapshot = manager.snapshot;
      const snapshotCalls: string[] = [];
      mm(snapshot, 'get', async (snapshotKey: string) => {
        snapshotCalls.push(`get:${snapshotKey}`);
        return store.get(snapshotKey) ?? null;
      });
      mm(snapshot, 'save', async (snapshotKey: string, value: string) => {
        snapshotCalls.push(`save:${snapshotKey}:${value}`);
        if (value === '["10.0.0.2"]') {
          saveStartedResolve!();
          await gate;
        }
        store.set(snapshotKey, value);
      });
      mm(snapshot, 'delete', async (snapshotKey: string) => {
        snapshotCalls.push(`delete:${snapshotKey}`);
        store.delete(snapshotKey);
      });
      const errors: Error[] = [];
      manager.on('error', (error: Error) => errors.push(error));

      const pending = manager.fetchServerList('save-unit');
      await started;
      manager.close();
      releaseSave!();

      assert.equal(await pending, null);
      assert.equal(store.get(key) ?? null, previous);
      assert.deepEqual(errors, []);
      if (previous === null) {
        assert.deepEqual(snapshotCalls, [
          `get:${key}`,
          `save:${key}:["10.0.0.2"]`,
          `delete:${key}`,
        ]);
      } else {
        assert.deepEqual(snapshotCalls, [
          `get:${key}`,
          `save:${key}:["10.0.0.2"]`,
          `save:${key}:${previous}`,
        ]);
      }
      mm.restore();
    }
  });

  it('LC-06: a closed manager performs no endpoint fetch or snapshot work', async () => {
    let requests = 0;
    const configuration = createDefaultConfiguration({
      endpoint: '127.0.0.1:8080',
      refreshInterval: 1_000_000,
      cacheDir,
      httpclient: {
        request: async () => {
          requests++;
          return { status: 200, data: '10.0.0.2\n' };
        },
      },
    });
    const manager = new ServerListManager({ configuration });
    const snapshot = manager.snapshot;
    let snapshotCalls = 0;
    mm(snapshot, 'get', async () => {
      snapshotCalls++;
      return null;
    });
    mm(snapshot, 'save', async () => {
      snapshotCalls++;
    });
    mm(snapshot, 'delete', async () => {
      snapshotCalls++;
    });
    manager.close();

    assert.equal(await manager.fetchServerList('closed-unit'), null);
    assert.equal(requests, 0);
    assert.equal(snapshotCalls, 0);
  });

  it('LC-06: close stops the sync loop after an in-flight refresh', async () => {
    let requests = 0;
    let settleRequest: ((result: { status: number; data: string }) => void) | undefined;
    const configuration = createDefaultConfiguration({
      endpoint: '127.0.0.1:8080',
      refreshInterval: 10,
      cacheDir,
      httpclient: {
        request: () => {
          requests++;
          if (requests === 1) {
            return Promise.resolve({ status: 200, data: '10.0.0.1\n' });
          }
          return new Promise((resolve) => {
            settleRequest = resolve;
          });
        },
      },
    });
    const manager = new ServerListManager({ configuration });
    const internals = manager as unknown as ManagerInternals;

    assert.ok(await manager.getCurrentServerAddr());
    for (let i = 0; i < 80 && requests < 2; i++) {
      await delay(5);
    }
    assert.equal(requests, 2);

    manager.close();
    settleRequest!({ status: 200, data: '10.0.0.2\n' });
    await delay(60);

    assert.equal(requests, 2);
    assert.equal(internals.syncTimer, null);
    assert.equal(internals.isSync, false);
  });
});
