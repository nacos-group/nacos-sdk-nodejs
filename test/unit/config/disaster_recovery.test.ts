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
import { readConfigWithFailover } from '../../../packages/client/src/config/disaster_recovery';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';

function createSnapshot(files: Record<string, string | null>) {
  return {
    cacheDir: '/tmp/nacos-test',
    async getFailover() {
      return null;
    },
    async get(key: string) {
      return files[key] ?? null;
    },
    async getSnapshotRecord(key: string) {
      const content = files[key] ?? null;
      return content === null ? null : { content };
    },
    async save() {},
    async saveSnapshotRecord() {},
    async delete() {},
  };
}

describe('test/unit/config/disaster_recovery.test.ts', () => {
  it('AUTH-06: refuses to serve a snapshot when credentials are rejected', async () => {
    let fallbackRead = false;
    await assert.rejects(
      () =>
        readConfigWithFailover({
          snapshotKey: 'config/g/d',
          snapshot: createSnapshot({ 'config/g/d': 'stale' }) as any,
          fetchFromServer: async () => {
            throw new NacosAuthError('forbidden', { resultCode: 403, errorCode: 403 });
          },
          readSnapshotFallback: async () => {
            fallbackRead = true;
            return 'stale';
          },
          isFatalError: (err) => err instanceof NacosAuthError,
          onServerError: () => {},
          clearSnapshot: async () => {},
        }),
      NacosAuthError,
    );
    assert.strictEqual(fallbackRead, false, 'rejected credentials must not read the snapshot');
  });

  it('falls back to the snapshot when the server is unreachable', async () => {
    const reported: Error[] = [];
    const result = await readConfigWithFailover({
      snapshotKey: 'config/g/d',
      snapshot: createSnapshot({ 'config/g/d': 'cached' }) as any,
      fetchFromServer: async () => {
        throw new NacosConnectionError('unreachable');
      },
      readSnapshotFallback: async () => 'cached',
      isFatalError: (err) => err instanceof NacosAuthError,
      onServerError: (err) => reported.push(err),
      clearSnapshot: async () => {},
    });
    assert.deepStrictEqual(result, { content: 'cached', source: 'snapshot' });
    assert.strictEqual(reported.length, 1);
  });
});
