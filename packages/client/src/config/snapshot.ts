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
import {
  ClientOptionKeys,
  IConfiguration,
  ISnapshot,
  SnapShotData,
  SnapshotRecord,
} from './interface';
import {
  encodeSnapshotRecord,
  decodeSnapshotRecord,
  encodeBrokenSnapshotPairMarker,
  isBrokenSnapshotPairMarker,
} from './snapshot_record';
import * as path from 'path';
import * as assert from 'assert';

import type { EventEmitter } from 'events';

const Base = require('sdk-base') as new (options: {
  configuration: IConfiguration;
}) => EventEmitter & {
  options: { configuration: IConfiguration };
  readonly isReady: boolean;
  ready(): Promise<void>;
  ready(flag: boolean | Error): void;
  ready(callback: (err: Error | null) => void): void;
  await(event: string): Promise<unknown>;
  await(emitter: EventEmitter, event: string): Promise<unknown>;
  awaitFirst(events: string[]): Promise<{ event: string; args: unknown[] }>;
  awaitFirst(emitter: EventEmitter, events: string[]): Promise<{ event: string; args: unknown[] }>;
  close(): Promise<void>;
};
const is = require('is-type-of');
const { mkdirp, rimraf } = require('mz-modules');
const debug = require('debug')('diamond-client:snapshot');
const fs = require('mz/fs');

interface FileBackup {
  known: boolean;
  exists: boolean;
  content?: string;
  error?: unknown;
}

export class Snapshot extends Base implements ISnapshot {
  private uuid = Math.random();
  // 快照写序号：与 pid/随机数共同构成唯一临时文件名，避免同进程并发写撞文件
  private writeSeq = 0;

  constructor(options: { configuration: IConfiguration }) {
    super(options);
    this.ready(true);
    debug(this.uuid);
  }

  get cacheDir() {
    return this.configuration.get(ClientOptionKeys.CACHE_DIR);
  }

  get configuration(): IConfiguration {
    return this.options.configuration;
  }

  async get(key: string): Promise<string | null> {
    const record = await this.getSnapshotRecord(key);
    return record === null ? null : record.content;
  }

  async getSnapshotRecord(key: string): Promise<SnapshotRecord | null> {
    const sidecar = await this.readSidecar(key);
    if (sidecar.broken) {
      return null;
    }
    if (sidecar.record !== null) {
      return sidecar.record;
    }
    const raw = await this.readRawSnapshot(key);
    return raw === null ? null : { content: raw };
  }

  private async readRawSnapshot(key: string): Promise<string | null> {
    const filepath = this.getSnapshotFile(key);
    try {
      return await fs.readFile(filepath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        (err as Error).name = 'SnapshotReadError';
        this.emit('error', err);
      }
    }
    return null;
  }

  async save(key: string, value: string | null | undefined): Promise<void> {
    const filepath = this.getSnapshotFile(key);
    // An empty string is valid snapshot content (spec §5); only null/undefined deletes
    if (value === null || value === undefined) {
      await this.delete(key);
      return;
    }
    const previousRaw = await this.backupFile(filepath);
    const written = await this.writeAtomic(filepath, value, key, value);
    if (!written) {
      return;
    }
    // Direct raw writes carry no encryptedDataKey, so discard any stale sidecar.
    const sidecarError = await this.removePath(this.getEncryptedDataKeySnapshotFile(key));
    if (sidecarError) {
      const restoreError = await this.restoreFile(filepath, previousRaw);
      if (restoreError !== null) {
        await this.reportRollbackFailure(key, restoreError, 'write');
      }
      this.emitDeleteError(sidecarError, key);
    }
  }

  async saveSnapshotRecord(key: string, record: SnapshotRecord): Promise<void> {
    const filepath = this.getSnapshotFile(key);
    const sidecarPath = this.getEncryptedDataKeySnapshotFile(key);
    const previousRaw = await this.backupFile(filepath);
    const rawWritten = await this.writeAtomic(filepath, record.content, key, record.content);
    if (!rawWritten) {
      return;
    }
    const sidecarWritten = await this.writeAtomic(
      sidecarPath,
      encodeSnapshotRecord(record),
      key,
      record.content,
    );
    if (!sidecarWritten) {
      const restoreError = await this.restoreFile(filepath, previousRaw);
      if (restoreError !== null) {
        await this.reportRollbackFailure(key, restoreError, 'write');
      }
    }
  }

  async getFailover(key: string): Promise<string | null> {
    const filepath = this.getFailoverFile(key);
    try {
      // 仅读取普通文件（对齐 Java SDK: !localPath.isFile() 时返回 null）
      const stat = await fs.stat(filepath);
      if (stat.isFile()) {
        return await fs.readFile(filepath, 'utf8');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        (err as Error).name = 'FailoverReadError';
        this.emit('error', err);
      }
    }
    return null;
  }

  async getFailoverMtime(key: string): Promise<number | null> {
    const filepath = this.getFailoverFile(key);
    try {
      const stat = await fs.stat(filepath);
      if (stat.isFile()) {
        return stat.mtimeMs;
      }
    } catch (err) {
      // 文件不存在属于正常情况，不上报错误
    }
    return null;
  }

  async delete(key: string): Promise<void> {
    const rawPath = this.getSnapshotFile(key);
    const sidecarPath = this.getEncryptedDataKeySnapshotFile(key);
    const rawBackup = await this.backupFile(rawPath);
    if (!rawBackup.known) {
      this.emitDeleteError(rawBackup.error, key);
      return;
    }
    const sidecarBackup = await this.backupFile(sidecarPath);
    if (!sidecarBackup.known) {
      this.emitDeleteError(sidecarBackup.error, key);
      return;
    }
    const targets = [
      { filepath: rawPath, backup: rawBackup },
      { filepath: sidecarPath, backup: sidecarBackup },
    ];
    const removed: Array<{ filepath: string; backup: FileBackup }> = [];
    let firstError: unknown = null;
    for (const target of targets) {
      if (!target.backup.exists) {
        continue;
      }
      const err = await this.removePath(target.filepath);
      if (err !== null) {
        firstError = err;
        break;
      }
      removed.push(target);
    }
    if (firstError === null) {
      return;
    }
    const rollbackErrors: unknown[] = [];
    for (const target of removed) {
      const restoreError = await this.restoreFile(target.filepath, target.backup);
      if (restoreError !== null) {
        rollbackErrors.push(restoreError);
      }
    }
    if (rollbackErrors.length > 0) {
      await this.reportRollbackFailure(key, rollbackErrors[0], 'delete');
    }
    this.emitDeleteError(firstError, key);
  }

  async batchSave(arr: Array<SnapShotData>): Promise<void> {
    assert(is.array(arr), '[diamond#Snapshot] batchSave(arr) arr should be an Array.');
    await Promise.all(arr.map(({ key, value }) => this.save(key, value)));
  }

  private async readSidecar(
    key: string,
  ): Promise<{ record: SnapshotRecord | null; broken: boolean }> {
    const filepath = this.getEncryptedDataKeySnapshotFile(key);
    let raw: string;
    try {
      raw = await fs.readFile(filepath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        (err as Error).name = 'SnapshotReadError';
        this.emit('error', err);
      }
      return { record: null, broken: false };
    }
    if (isBrokenSnapshotPairMarker(raw)) {
      const err = new Error(`Incomplete snapshot pair for key=${key}`);
      err.name = 'SnapshotReadError';
      this.emit('error', err);
      return { record: null, broken: true };
    }
    const record = decodeSnapshotRecord(raw);
    if (record === null) {
      const err = new Error(`Invalid snapshot sidecar for key=${key}`);
      err.name = 'SnapshotReadError';
      this.emit('error', err);
    }
    return { record, broken: false };
  }

  private async writeAtomic(
    filepath: string,
    value: string,
    key: string,
    originalValue: string,
  ): Promise<boolean> {
    // 每次写用唯一临时文件名（pid + 递增序号 + 随机），避免同进程并发写同一 key 时复用同一
    // 临时文件：先完成 rename 的一方会让另一方 rename 到已不存在的文件而报 ENOENT
    const tmpPath = `${filepath}.${process.pid}.${++this.writeSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await mkdirp(path.dirname(filepath));
      // 先写临时文件再 rename，避免多进程读到写一半的内容
      await fs.writeFile(tmpPath, value);
      await fs.rename(tmpPath, filepath);
      return true;
    } catch (err) {
      // rename 未完成时清理残留临时文件，避免磁盘泄漏
      try {
        await fs.unlink(tmpPath);
      } catch (_) {
        // 临时文件可能已被 rename 移走或从未创建，忽略清理失败
      }
      (err as Error).name = 'SnapshotWriteError';
      (err as Error & { key?: string }).key = key;
      (err as Error & { value?: string | null }).value = originalValue;
      this.emit('error', err);
      return false;
    }
  }

  private async backupFile(filepath: string): Promise<FileBackup> {
    try {
      return { known: true, exists: true, content: await fs.readFile(filepath, 'utf8') };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { known: true, exists: false };
      }
      return { known: false, exists: false, error: err };
    }
  }

  /** Restores one changed file; returns null on success or the failure otherwise. */
  private async restoreFile(filepath: string, backup: FileBackup): Promise<unknown> {
    if (!backup.known) {
      return (
        backup.error ??
        new Error(`[Snapshot] previous content is unavailable for ${path.basename(filepath)}`)
      );
    }
    let tmpPath: string | null = null;
    try {
      if (!backup.exists) {
        await rimraf(filepath);
        return null;
      }
      tmpPath = `${filepath}.${process.pid}.${++this.writeSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await mkdirp(path.dirname(filepath));
      await fs.writeFile(tmpPath, backup.content ?? '');
      await fs.rename(tmpPath, filepath);
      tmpPath = null;
      return null;
    } catch (err) {
      if (tmpPath !== null) {
        try {
          await fs.unlink(tmpPath);
        } catch (_cleanupError) {
          // Ignore cleanup failures; rollback is best effort.
        }
      }
      return err;
    }
  }

  private async markPairBroken(key: string): Promise<unknown> {
    const filepath = this.getEncryptedDataKeySnapshotFile(key);
    const tmpPath = `${filepath}.${process.pid}.${++this.writeSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await mkdirp(path.dirname(filepath));
      await fs.writeFile(tmpPath, encodeBrokenSnapshotPairMarker());
      await fs.rename(tmpPath, filepath);
      return null;
    } catch (err) {
      try {
        await fs.unlink(tmpPath);
      } catch (_cleanupError) {
        // Ignore cleanup failures; the rollback error is already reported.
      }
      return err;
    }
  }

  private async reportRollbackFailure(
    key: string,
    err: unknown,
    operation: 'write' | 'delete',
  ): Promise<void> {
    const markError = await this.markPairBroken(key);
    const error = err instanceof Error ? err : new Error(String(err));
    error.name = operation === 'delete' ? 'SnapshotDeleteError' : 'SnapshotWriteError';
    (error as Error & { key?: string }).key = key;
    this.emit('error', error);
    if (markError !== null) {
      const markFailure = markError instanceof Error ? markError : new Error(String(markError));
      markFailure.name = operation === 'delete' ? 'SnapshotDeleteError' : 'SnapshotWriteError';
      (markFailure as Error & { key?: string }).key = key;
      this.emit('error', markFailure);
    }
  }

  private async removePath(filepath: string): Promise<unknown> {
    try {
      await rimraf(filepath);
      return null;
    } catch (err) {
      return err;
    }
  }

  private emitDeleteError(err: unknown, key: string): void {
    if (!(err instanceof Error)) {
      err = new Error(String(err));
    }
    (err as Error).name = 'SnapshotDeleteError';
    (err as Error & { key?: string }).key = key;
    this.emit('error', err);
  }

  private getSnapshotFile(key: string): string {
    return path.join(this.cacheDir, 'snapshot', key);
  }

  private getEncryptedDataKeySnapshotFile(key: string): string {
    return path.join(this.cacheDir, 'encrypted-data-key', 'snapshot', key);
  }

  private getFailoverFile(key: string): string {
    return path.join(this.cacheDir, 'failover', key);
  }
}
