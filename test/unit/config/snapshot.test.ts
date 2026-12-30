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
import {
  failoverPaths,
  writeFailoverContent,
  writeFailoverDataKey,
  writeFailoverGeneration,
  writeFailoverPair,
} from '../../support/failover_files';

const fs = require('mz/fs');
const path = require('path');
const mm = require('mm');
import * as assert from 'assert';
const { mkdirp, rimraf } = require('mz-modules');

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
      assert(!content, 'saving null removes the snapshot');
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

    it('CFG-60: stores raw content and a paired sidecar key, and deletes both', async () => {
      const key = 'paired';
      const content = '{"__nacos_snapshot_v1__":1,"content":"x","encryptedDataKey":"fake"}';
      await snapshot.saveSnapshotRecord(key, { content, encryptedDataKey: 'edk-v1' });
      assert.strictEqual(await snapshot.get(key), content);
      assert.deepStrictEqual(await snapshot.getSnapshotRecord(key), {
        content,
        encryptedDataKey: 'edk-v1',
      });
      const rawPath = (
        snapshot as unknown as { getSnapshotFile(key: string): string }
      ).getSnapshotFile(key);
      const sidecarPath = (
        snapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
      ).getEncryptedDataKeySnapshotFile(key);
      assert.strictEqual(await fs.readFile(rawPath, 'utf8'), content);
      assert(await fs.exists(sidecarPath));
      assert(
        sidecarPath.includes(path.join('encrypted-data-key', 'snapshot')),
        'sidecar lives under the encrypted-data-key snapshot tree',
      );

      await snapshot.delete(key);
      assert.strictEqual(await fs.exists(rawPath), false);
      assert.strictEqual(await fs.exists(sidecarPath), false);
      assert.strictEqual(await snapshot.getSnapshotRecord(key), null);
    });

    it('CFG-60: direct raw saves clear a stale sidecar so old keys never pair with new content', async () => {
      const key = 'clear-pair';
      await snapshot.saveSnapshotRecord(key, { content: 'v1', encryptedDataKey: 'edk-v1' });
      await snapshot.saveSnapshotRecord(key, { content: 'v2', encryptedDataKey: 'edk-v2' });
      assert.deepStrictEqual(await snapshot.getSnapshotRecord(key), {
        content: 'v2',
        encryptedDataKey: 'edk-v2',
      });

      await snapshot.save(key, 'v3-plain');
      assert.strictEqual(await snapshot.get(key), 'v3-plain');
      assert.deepStrictEqual(await snapshot.getSnapshotRecord(key), { content: 'v3-plain' });
    });

    it('CFG-34: restores the previous raw and sidecar pair when a direct save cannot clear the sidecar', async () => {
      const key = 'direct-rollback';
      await snapshot.saveSnapshotRecord(key, { content: 'v1', encryptedDataKey: 'edk-v1' });
      mm.error(require('fs'), 'unlink', 'mock error');
      let error: unknown;
      snapshot.once('error', (err: unknown) => {
        error = err;
      });
      await snapshot.save(key, 'v2-plain');
      mm.restore();

      assert(error instanceof Error);
      assert.strictEqual(error.name, 'SnapshotDeleteError');
      assert.strictEqual(await snapshot.get(key), 'v1');
      assert.deepStrictEqual(await snapshot.getSnapshotRecord(key), {
        content: 'v1',
        encryptedDataKey: 'edk-v1',
      });
    });

    it('CFG-34: rolls raw content back when the sidecar write fails partway', async () => {
      const key = 'rollback';
      await snapshot.saveSnapshotRecord(key, { content: 'v1', encryptedDataKey: 'edk-v1' });
      const originalWriteFile = fs.writeFile.bind(fs);
      mm(fs, 'writeFile', async (filepath: string, value: unknown) => {
        if (String(filepath).includes('encrypted-data-key')) {
          throw new Error('sidecar write failed');
        }
        return originalWriteFile(filepath, value);
      });
      let error: unknown;
      snapshot.once('error', (err: unknown) => {
        error = err;
      });
      await snapshot.saveSnapshotRecord(key, { content: 'v2', encryptedDataKey: 'edk-v2' });
      mm.restore();

      assert(error instanceof Error);
      assert.strictEqual(error.name, 'SnapshotWriteError');
      assert.strictEqual(error.message, 'sidecar write failed');
      assert.strictEqual(await snapshot.get(key), 'v1');
      assert.deepStrictEqual(await snapshot.getSnapshotRecord(key), {
        content: 'v1',
        encryptedDataKey: 'edk-v1',
      });
    });
  });

  describe('getFailoverRecord()', () => {
    it('CFG-59: pairs failover content with its trimmed data key and detects either file changing', async () => {
      const key = 'pair-record';
      const contentPath = path.join(cacheDir, 'failover', key);
      const keyPath = path.join(cacheDir, 'encrypted-data-key', 'failover', key);
      await mkdirp(path.dirname(contentPath));
      await mkdirp(path.dirname(keyPath));

      assert.strictEqual(await snapshot.getFailoverRecord(key), null);

      await fs.writeFile(contentPath, 'CIPHERTEXT');
      await fs.utimes(contentPath, new Date(1000), new Date(1000));
      const contentOnly = await snapshot.getFailoverRecord(key);
      assert(contentOnly);
      assert.strictEqual(contentOnly.content, 'CIPHERTEXT');
      assert.strictEqual(contentOnly.mtime, 1000);
      assert.strictEqual('encryptedDataKey' in contentOnly, false);
      assert.strictEqual(await snapshot.getFailover(key), 'CIPHERTEXT');

      await fs.writeFile(keyPath, '  EDK-1\n');
      await fs.utimes(keyPath, new Date(5000), new Date(5000));
      const withKey = await snapshot.getFailoverRecord(key);
      assert(withKey);
      assert.strictEqual(withKey.content, 'CIPHERTEXT');
      assert.strictEqual(withKey.encryptedDataKey, 'EDK-1');
      assert.strictEqual(withKey.mtime, 1000);
      assert.notStrictEqual(withKey.changeToken, contentOnly.changeToken);

      await fs.writeFile(keyPath, 'EDK-2');
      await fs.utimes(keyPath, new Date(6000), new Date(6000));
      const rotated = await snapshot.getFailoverRecord(key);
      assert(rotated);
      assert.strictEqual(rotated.encryptedDataKey, 'EDK-2');
      assert.notStrictEqual(rotated.changeToken, withKey.changeToken);

      await fs.writeFile(keyPath, ' \n ');
      await fs.utimes(keyPath, new Date(7000), new Date(7000));
      const blankKey = await snapshot.getFailoverRecord(key);
      assert(blankKey);
      assert.strictEqual('encryptedDataKey' in blankKey, false);
      assert.notStrictEqual(blankKey.changeToken, rotated.changeToken);

      await fs.unlink(keyPath);
      const removedKey = await snapshot.getFailoverRecord(key);
      assert(removedKey);
      assert.strictEqual('encryptedDataKey' in removedKey, false);
      assert.notStrictEqual(removedKey.changeToken, blankKey.changeToken);

      await fs.unlink(contentPath);
      assert.strictEqual(await snapshot.getFailoverRecord(key), null);
      assert.strictEqual(await snapshot.getFailover(key), null);
      assert.strictEqual(await snapshot.getFailoverMtime(key), null);
    });

    it('CFG-59: detects content and key changes even when timestamps are unchanged', async () => {
      const key = 'pair-preserved-mtime';
      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-A', 'EDK-A', {
        contentMtime: 1000,
        keyMtime: 2000,
      });
      const first = await snapshot.getFailoverRecord(key);
      assert(first);
      assert.strictEqual(first.content, 'CIPHERTEXT-A');
      assert.strictEqual(first.encryptedDataKey, 'EDK-A');
      assert.strictEqual(first.mtime, 1000);

      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-B', 'EDK-B', {
        contentMtime: 1000,
        keyMtime: 2000,
      });
      const contentChanged = await snapshot.getFailoverRecord(key);
      assert(contentChanged);
      assert.strictEqual(contentChanged.content, 'CIPHERTEXT-B');
      assert.strictEqual(contentChanged.encryptedDataKey, 'EDK-B');
      assert.strictEqual(contentChanged.mtime, 1000);
      assert.notStrictEqual(contentChanged.changeToken, first.changeToken);

      await writeFailoverDataKey(cacheDir, key, 'EDK-C', 2000);
      const keyChanged = await snapshot.getFailoverRecord(key);
      assert(keyChanged);
      assert.strictEqual(keyChanged.content, 'CIPHERTEXT-B');
      assert.strictEqual(keyChanged.encryptedDataKey, 'EDK-C');
      assert.strictEqual(keyChanged.mtime, 1000);
      assert.notStrictEqual(keyChanged.changeToken, contentChanged.changeToken);
    });

    it('CFG-59: retries transient key read errors and rejects instead of recording a missing key', async () => {
      const key = 'pair-transient-eio';
      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT', 'EDK-1', {
        contentMtime: 1000,
        keyMtime: 2000,
      });
      const paths = failoverPaths(cacheDir, key);
      const originalRead = fs.readFile;
      let failKeyReads = 1;
      mm(fs, 'readFile', function (filepath: string, ...args: unknown[]) {
        if (filepath === paths.dataKey && failKeyReads > 0) {
          failKeyReads -= 1;
          const error: NodeJS.ErrnoException = new Error('EIO: transient key read failure');
          error.code = 'EIO';
          return Promise.reject(error);
        }
        return originalRead.apply(fs, [filepath, ...args]);
      });

      const retried = await snapshot.getFailoverRecord(key);
      assert(retried);
      assert.strictEqual(retried.content, 'CIPHERTEXT');
      assert.strictEqual(retried.encryptedDataKey, 'EDK-1');

      failKeyReads = Number.MAX_SAFE_INTEGER;
      await assert.rejects(
        () => snapshot.getFailoverRecord(key),
        (error: unknown) => error instanceof Error && error.name === 'FailoverReadError',
      );

      mm.restore();
      const recovered = await snapshot.getFailoverRecord(key);
      assert(recovered);
      assert.strictEqual(recovered.encryptedDataKey, 'EDK-1');
    });

    it('CFG-59: retries a pair that changes across the read and rejects an unstable mixed pair', async () => {
      const key = 'pair-changing-read';
      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-A', 'EDK-A', {
        contentMtime: 1000,
        keyMtime: 2000,
      });
      const paths = failoverPaths(cacheDir, key);
      const originalRead = fs.readFile;
      let switched = false;
      mm(fs, 'readFile', async function (filepath: string, ...args: unknown[]) {
        const result = await originalRead.apply(fs, [filepath, ...args]);
        if (filepath === paths.content && !switched) {
          switched = true;
          await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-B', 'EDK-B', {
            contentMtime: 1000,
            keyMtime: 2000,
          });
        }
        return result;
      });

      const record = await snapshot.getFailoverRecord(key);
      assert(record);
      assert.strictEqual(record.content, 'CIPHERTEXT-B');
      assert.strictEqual(record.encryptedDataKey, 'EDK-B');
      mm.restore();

      let flip = 0;
      mm(fs, 'readFile', function (filepath: string, ...args: unknown[]) {
        if (filepath === paths.content) {
          flip += 1;
          return Promise.resolve(`C${flip}`);
        }
        if (filepath === paths.dataKey) {
          flip += 1;
          return Promise.resolve(`K${flip}`);
        }
        return originalRead.apply(fs, [filepath, ...args]);
      });
      await assert.rejects(
        () => snapshot.getFailoverRecord(key),
        (error: unknown) => error instanceof Error && error.name === 'FailoverReadError',
      );
    });

    it('CFG-59: uses an optional generation manifest as a strict pair fence', async () => {
      const key = 'pair-generation-fence';
      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-A', 'EDK-A', {
        contentMtime: 1000,
        keyMtime: 2000,
        manifest: true,
      });
      const fenced = await snapshot.getFailoverRecord(key);
      assert(fenced);
      assert.strictEqual(fenced.content, 'CIPHERTEXT-A');
      assert.strictEqual(fenced.encryptedDataKey, 'EDK-A');

      await writeFailoverContent(cacheDir, key, 'CIPHERTEXT-B', 1000);
      await writeFailoverDataKey(cacheDir, key, 'EDK-B', 2000);
      await assert.rejects(
        () => snapshot.getFailoverRecord(key),
        (error: unknown) => error instanceof Error && error.name === 'FailoverReadError',
      );
    });

    it('CFG-59: keeps a generation manifest fence when content is absent', async () => {
      const key = 'pair-manifest-absent-content';
      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-A', 'EDK-A', {
        contentMtime: 1000,
        keyMtime: 2000,
        manifest: true,
      });
      const paths = failoverPaths(cacheDir, key);
      await fs.unlink(paths.content);

      await assert.rejects(
        () => snapshot.getFailoverRecord(key),
        (error: unknown) => error instanceof Error && error.name === 'FailoverReadError',
      );

      await fs.unlink(paths.generation);
      assert.strictEqual(await snapshot.getFailoverRecord(key), null);
    });

    it('CFG-59: does not read a stale key file when content is absent without a manifest', async () => {
      const key = 'pair-absent-content-stale-key';
      await writeFailoverPair(cacheDir, key, 'CIPHERTEXT-A', 'EDK-A', {
        contentMtime: 1000,
        keyMtime: 2000,
      });
      const paths = failoverPaths(cacheDir, key);
      await fs.unlink(paths.content);
      const originalRead = fs.readFile;
      let keyReads = 0;
      mm(fs, 'readFile', function (filepath: string, ...args: unknown[]) {
        if (filepath === paths.dataKey) {
          keyReads += 1;
          const error: NodeJS.ErrnoException = new Error('EACCES: stale key is unreadable');
          error.code = 'EACCES';
          return Promise.reject(error);
        }
        return originalRead.apply(fs, [filepath, ...args]);
      });

      assert.strictEqual(await snapshot.getFailoverRecord(key), null);
      assert.strictEqual(keyReads, 0);
    });

    it('CFG-59: trims failover keys with Java whitespace semantics only', async () => {
      const key = 'pair-java-whitespace-key';
      const content = 'CIPHERTEXT';
      const nbsp = '\u00a0';
      const bom = '\ufeff';
      await writeFailoverContent(cacheDir, key, content, 1000);
      await writeFailoverDataKey(cacheDir, key, ` \n${nbsp}EDK${bom}`, 2000);
      await writeFailoverGeneration(cacheDir, key, content, ` \n${nbsp}EDK${bom}`);

      const preserved = await snapshot.getFailoverRecord(key);
      assert(preserved);
      assert.strictEqual(preserved.encryptedDataKey, `${nbsp}EDK${bom}`);

      await fs.unlink(failoverPaths(cacheDir, key).generation);
      await writeFailoverDataKey(cacheDir, key, nbsp, 2000);
      const nbspOnly = await snapshot.getFailoverRecord(key);
      assert(nbspOnly);
      assert.strictEqual(nbspOnly.encryptedDataKey, nbsp);

      await writeFailoverDataKey(cacheDir, key, bom, 2000);
      const bomOnly = await snapshot.getFailoverRecord(key);
      assert(bomOnly);
      assert.strictEqual(bomOnly.encryptedDataKey, bom);

      await writeFailoverDataKey(cacheDir, key, ' \n\t ', 2000);
      const blank = await snapshot.getFailoverRecord(key);
      assert(blank);
      assert.strictEqual('encryptedDataKey' in blank, false);
    });
  });
});
