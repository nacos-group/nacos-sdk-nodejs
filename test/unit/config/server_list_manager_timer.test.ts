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
