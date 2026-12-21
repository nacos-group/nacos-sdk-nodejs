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
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { createDefaultConfiguration } from '../../support/config';

const fs = require('mz/fs');
const path = require('path');
const mm = require('mm');
import * as assert from 'assert';
const { rimraf } = require('mz-modules');

const cacheDir = path.join(__dirname, '.cache');

describe('test/snapshot.test.ts', () => {
  let snapshot: Snapshot;
  before(async () => {
    const configuration = createDefaultConfiguration({
      cacheDir,
    });
    snapshot = new Snapshot({ configuration });
    await snapshot.ready();
  });
  afterEach(mm.restore);
  after(async () => {
    await rimraf(cacheDir);
  });

  describe('save()', () => {
    it('should get/save snapshot ok', async () => {
      const key = 'foo';
      let content = await snapshot.get(key);
      assert(!content);
      await snapshot.save(key, 'bar');
      content = await snapshot.get(key);
      assert(content === 'bar');

      await snapshot.save(key, null);
      content = await snapshot.get(key);
      assert(!content, 'saving empty content removes the snapshot');
    });

    it('CFG-17: keeps an empty string snapshot as an empty file', async () => {
      const key = 'empty';
      await snapshot.save(key, '');
      const exists = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(exists, 'empty string snapshot should be persisted as a zero-byte file');
      let content = await snapshot.get(key);
      assert.strictEqual(content, '');
      await snapshot.save(key, null);
      content = await snapshot.get(key);
      assert.strictEqual(content, null);
      assert(
        !(await fs.exists(
          (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
        )),
      );
    });

    it('should delete snapshot ok', async () => {
      const key = 'foo';
      await snapshot.save(key, 'bar');
      let isExist = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(isExist);
      await snapshot.delete(key);
      isExist = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(!isExist);
    });

    it('should throw error if  batchSave param not Array', async () => {
      let error: unknown;
      try {
        await snapshot.batchSave({ key: 'key', value: 'value' } as unknown as Parameters<
          Snapshot['batchSave']
        >[0]);
      } catch (err) {
        error = err;
      }
      assert(error instanceof Error);
      assert(error.message === '[diamond#Snapshot] batchSave(arr) arr should be an Array.');
    });

    it('should emit error when save error', async () => {
      mm.error(fs, 'writeFile', 'mock error');
      const key = 'key';
      let error: unknown;
      try {
        await Promise.all([snapshot.await('error'), snapshot.save(key, 'content')]);
      } catch (err) {
        error = err;
      }
      assert(error instanceof Error);
      assert(error.name === 'SnapshotWriteError');
      assert(error.message === 'mock error');
      const isExist = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(!isExist);
    });

    it('should emit error when getSnapshot error', async () => {
      mm.error(fs, 'readFile', 'mock error');
      const key = 'key';
      await snapshot.save(key, 'content');
      let error: unknown;
      try {
        await Promise.all([snapshot.await('error'), snapshot.get(key)]);
      } catch (err) {
        error = err;
      }
      assert(error instanceof Error);
      assert(error.name === 'SnapshotReadError');
      assert(error.message === 'mock error');
      const isExist = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(isExist);
    });

    it('should delete key ok', async () => {
      const key = path.join('group', 'id');
      await snapshot.save(key, 'value');
      const value = await snapshot.get(key);
      assert(value === 'value');
      let isExist = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(isExist);
      await snapshot.delete(key);
      isExist = await fs.exists(
        (snapshot as unknown as { getSnapshotFile(key: string): string }).getSnapshotFile(key),
      );
      assert(!isExist);
      await snapshot.delete(key);
    });

    it('should delete with error', async () => {
      mm.error(require('fs'), 'unlink', 'mock error');
      const key = 'foo1';
      await snapshot.save(key, 'value');
      let error: unknown;
      try {
        await Promise.all([snapshot.await('error'), snapshot.delete(key)]);
      } catch (err) {
        error = err;
      }
      assert(error instanceof Error);
      assert(error.name === 'SnapshotDeleteError');
      assert('key' in error && error.key === key);
      assert(error.message === 'mock error');
    });

    it('should batchSave ok', async () => {
      await snapshot.batchSave([
        { key: 'key1', value: 'value1' },
        { key: 'key2', value: 'value2' },
      ]);
      let data = await snapshot.get('key1');
      assert(data === 'value1');
      data = await snapshot.get('key2');
      assert(data === 'value2');
    });
  });
});
