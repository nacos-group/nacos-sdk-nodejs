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

    it('CFG-76: restores the paired raw and sidecar files when deleting either one fails', async () => {
      const nodeFs = require('fs');
      for (const target of ['raw', 'sidecar'] as const) {
        const key = `delete-rollback-${target}`;
        await snapshot.saveSnapshotRecord(key, {
          content: 'ciphertext-v1',
          encryptedDataKey: 'edk-v1',
        });
        const rawPath = (
          snapshot as unknown as { getSnapshotFile(key: string): string }
        ).getSnapshotFile(key);
        const sidecarPath = (
          snapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
        ).getEncryptedDataKeySnapshotFile(key);
        const failingPath = target === 'raw' ? rawPath : sidecarPath;
        const originalUnlink = nodeFs.unlink;
        mm(nodeFs, 'unlink', (filepath: string, callback: (err?: Error | null) => void) => {
          if (String(filepath) === failingPath) {
            const err = new Error(`${target} delete failed`) as NodeJS.ErrnoException;
            err.code = 'EACCES';
            callback(err);
            return;
          }
          originalUnlink.call(nodeFs, filepath, callback);
        });
        const errors: unknown[] = [];
        const onError = (err: unknown) => errors.push(err);
        snapshot.on('error', onError);
        try {
          await snapshot.delete(key);
        } finally {
          snapshot.off('error', onError);
          mm.restore();
        }

        assert.strictEqual(errors.length, 1);
        const error = errors[0] as Error & { key?: string };
        assert.strictEqual(error.name, 'SnapshotDeleteError');
        assert.strictEqual(error.key, key);
        assert.strictEqual(await fs.exists(rawPath), true);
        assert.strictEqual(await fs.exists(sidecarPath), true);
        assert.strictEqual(await fs.readFile(rawPath, 'utf8'), 'ciphertext-v1');
        assert.deepStrictEqual(await snapshot.getSnapshotRecord(key), {
          content: 'ciphertext-v1',
          encryptedDataKey: 'edk-v1',
        });
      }
    });

    it('CFG-77: reports sidecar filesystem errors instead of treating them as missing', async () => {
      const key = 'sidecar-read-eloop';
      await snapshot.saveSnapshotRecord(key, {
        content: 'ciphertext-v1',
        encryptedDataKey: 'edk-v1',
      });
      const sidecarPath = (
        snapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
      ).getEncryptedDataKeySnapshotFile(key);
      await fs.unlink(sidecarPath);
      await fs.symlink(sidecarPath, sidecarPath);
      const errors: unknown[] = [];
      const onError = (err: unknown) => errors.push(err);
      snapshot.on('error', onError);
      let record;
      try {
        record = await snapshot.getSnapshotRecord(key);
      } finally {
        snapshot.off('error', onError);
        await fs.unlink(sidecarPath);
      }

      assert.deepStrictEqual(record, { content: 'ciphertext-v1' });
      assert.strictEqual(errors.length, 1);
      const error = errors[0] as NodeJS.ErrnoException;
      assert.strictEqual(error.name, 'SnapshotReadError');
      assert.strictEqual(error.code, 'ELOOP');
    });

    it('CFG-77: reports raw filesystem errors instead of treating them as missing', async () => {
      const key = 'raw-read-eloop';
      await snapshot.save(key, 'raw-value');
      const rawPath = (
        snapshot as unknown as { getSnapshotFile(key: string): string }
      ).getSnapshotFile(key);
      await fs.unlink(rawPath);
      await fs.symlink(rawPath, rawPath);
      const errors: unknown[] = [];
      const onError = (err: unknown) => errors.push(err);
      snapshot.on('error', onError);
      let value;
      try {
        value = await snapshot.get(key);
      } finally {
        snapshot.off('error', onError);
        await fs.unlink(rawPath);
      }

      assert.strictEqual(value, null);
      assert.strictEqual(errors.length, 1);
      const error = errors[0] as NodeJS.ErrnoException;
      assert.strictEqual(error.name, 'SnapshotReadError');
      assert.strictEqual(error.code, 'ELOOP');
    });

    it('CFG-77: keeps a missing sidecar silent and falls back to the raw snapshot', async () => {
      const key = 'sidecar-missing';
      await snapshot.save(key, 'raw-value');
      const errors: unknown[] = [];
      const onError = (err: unknown) => errors.push(err);
      snapshot.on('error', onError);
      let record;
      try {
        record = await snapshot.getSnapshotRecord(key);
      } finally {
        snapshot.off('error', onError);
      }

      assert.deepStrictEqual(record, { content: 'raw-value' });
      assert.deepStrictEqual(errors, []);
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

    it('CFG-79: aborts deletion before changing either file when a backup cannot be read', async () => {
      for (const target of ['raw', 'sidecar'] as const) {
        const key = `delete-backup-unreadable-${target}`;
        await snapshot.saveSnapshotRecord(key, {
          content: 'ciphertext-v1',
          encryptedDataKey: 'edk-v1',
        });
        const rawPath = (
          snapshot as unknown as { getSnapshotFile(key: string): string }
        ).getSnapshotFile(key);
        const sidecarPath = (
          snapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
        ).getEncryptedDataKeySnapshotFile(key);
        const failingPath = target === 'raw' ? rawPath : sidecarPath;
        const originalReadFile = fs.readFile.bind(fs);
        mm(fs, 'readFile', async (filepath: string, encoding?: string) => {
          if (String(filepath) === failingPath) {
            const err = new Error(`${target} backup read failed`) as NodeJS.ErrnoException;
            err.code = 'EIO';
            throw err;
          }
          return originalReadFile(filepath, encoding);
        });
        const errors: unknown[] = [];
        const onError = (err: unknown) => errors.push(err);
        snapshot.on('error', onError);
        try {
          await snapshot.delete(key);
        } finally {
          snapshot.off('error', onError);
          mm.restore();
        }

        assert.strictEqual(errors.length, 1);
        const error = errors[0] as NodeJS.ErrnoException & { key?: string };
        assert.strictEqual(error.name, 'SnapshotDeleteError');
        assert.strictEqual(error.key, key);
        assert.strictEqual(error.code, 'EIO');
        assert.strictEqual(await fs.readFile(rawPath, 'utf8'), 'ciphertext-v1');
        assert.strictEqual(await fs.exists(sidecarPath), true);

        const fresh = new Snapshot({
          configuration: createDefaultConfiguration({ cacheDir }),
        });
        assert.deepStrictEqual(await fresh.getSnapshotRecord(key), {
          content: 'ciphertext-v1',
          encryptedDataKey: 'edk-v1',
        });
      }
    });

    it('CFG-80: marks a snapshot pair unusable when deletion rollback fails', async () => {
      const key = 'delete-rollback-unrecoverable';
      await snapshot.saveSnapshotRecord(key, {
        content: 'ciphertext-v1',
        encryptedDataKey: 'edk-v1',
      });
      const rawPath = (
        snapshot as unknown as { getSnapshotFile(key: string): string }
      ).getSnapshotFile(key);
      const sidecarPath = (
        snapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
      ).getEncryptedDataKeySnapshotFile(key);
      const nodeFs = require('fs');
      const originalUnlink = nodeFs.unlink;
      mm(nodeFs, 'unlink', (filepath: string, callback: (err?: Error | null) => void) => {
        if (String(filepath) === sidecarPath) {
          const err = new Error('sidecar delete failed') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          callback(err);
          return;
        }
        originalUnlink.call(nodeFs, filepath, callback);
      });
      const originalRename = fs.rename.bind(fs);
      mm(fs, 'rename', async (from: string, to: string) => {
        if (String(to) === rawPath) {
          const err = new Error('raw restore failed') as NodeJS.ErrnoException;
          err.code = 'EIO';
          throw err;
        }
        return originalRename(from, to);
      });
      const errors: unknown[] = [];
      const onError = (err: unknown) => errors.push(err);
      snapshot.on('error', onError);
      try {
        await snapshot.delete(key);
      } finally {
        snapshot.off('error', onError);
        mm.restore();
      }

      const deleteErrors = errors as Array<NodeJS.ErrnoException & { key?: string }>;
      assert.strictEqual(deleteErrors.length, 2);
      assert(deleteErrors.every((err) => err.name === 'SnapshotDeleteError' && err.key === key));
      assert.deepStrictEqual(
        deleteErrors.map((err) => err.code),
        ['EIO', 'EACCES'],
      );
      assert.strictEqual(await fs.exists(rawPath), false);
      assert.strictEqual(await fs.exists(sidecarPath), true);

      const fresh = new Snapshot({
        configuration: createDefaultConfiguration({ cacheDir }),
      });
      const freshErrors: unknown[] = [];
      fresh.on('error', (err: unknown) => freshErrors.push(err));
      const record = await fresh.getSnapshotRecord(key);
      assert.strictEqual(record, null);
      assert.strictEqual(freshErrors.length, 1);
      const readError = freshErrors[0] as Error;
      assert.strictEqual(readError.name, 'SnapshotReadError');
      assert.match(readError.message, /Incomplete snapshot pair/);
    });

    it('CFG-80: never falls back to raw data when a failed save rollback leaves a broken pair', async () => {
      const key = 'save-rollback-unrecoverable';
      await snapshot.saveSnapshotRecord(key, {
        content: 'ciphertext-v1',
        encryptedDataKey: 'edk-v1',
      });
      const rawPath = (
        snapshot as unknown as { getSnapshotFile(key: string): string }
      ).getSnapshotFile(key);
      const sidecarPath = (
        snapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
      ).getEncryptedDataKeySnapshotFile(key);
      const originalWriteFile = fs.writeFile.bind(fs);
      let sidecarWrites = 0;
      mm(fs, 'writeFile', async (filepath: string, value: unknown) => {
        if (String(filepath).startsWith(sidecarPath)) {
          sidecarWrites += 1;
          if (sidecarWrites === 1) {
            const err = new Error('sidecar write failed') as NodeJS.ErrnoException;
            err.code = 'ENOSPC';
            throw err;
          }
        }
        return originalWriteFile(filepath, value);
      });
      const originalRename = fs.rename.bind(fs);
      let rawRenames = 0;
      mm(fs, 'rename', async (from: string, to: string) => {
        if (String(to) === rawPath) {
          rawRenames += 1;
          if (rawRenames === 2) {
            const err = new Error('raw restore failed') as NodeJS.ErrnoException;
            err.code = 'EIO';
            throw err;
          }
        }
        return originalRename(from, to);
      });
      const errors: unknown[] = [];
      const onError = (err: unknown) => errors.push(err);
      snapshot.on('error', onError);
      try {
        await snapshot.saveSnapshotRecord(key, {
          content: 'ciphertext-v2',
          encryptedDataKey: 'edk-v2',
        });
      } finally {
        snapshot.off('error', onError);
        mm.restore();
      }

      const writeErrors = errors as Array<NodeJS.ErrnoException & { key?: string }>;
      assert.strictEqual(writeErrors.length, 2);
      assert(writeErrors.every((err) => err.name === 'SnapshotWriteError' && err.key === key));
      assert.deepStrictEqual(
        writeErrors.map((err) => err.code),
        ['ENOSPC', 'EIO'],
      );
      assert.strictEqual(await fs.readFile(rawPath, 'utf8'), 'ciphertext-v2');
      assert.strictEqual(await fs.exists(sidecarPath), true);

      const fresh = new Snapshot({
        configuration: createDefaultConfiguration({ cacheDir }),
      });
      const freshErrors: unknown[] = [];
      fresh.on('error', (err: unknown) => freshErrors.push(err));
      const record = await fresh.getSnapshotRecord(key);
      assert.strictEqual(record, null, 'raw ciphertext must not be exposed as a legacy snapshot');
      assert.strictEqual(freshErrors.length, 1);
      const readError = freshErrors[0] as Error;
      assert.strictEqual(readError.name, 'SnapshotReadError');
      assert.match(readError.message, /Incomplete snapshot pair/);

      assert.strictEqual(
        await fresh.get(key),
        null,
        'legacy Snapshot.get must not expose the surviving raw file',
      );
      assert.strictEqual(freshErrors.length, 2);
      assert.match((freshErrors[1] as Error).message, /Incomplete snapshot pair/);
    });
  });
});
