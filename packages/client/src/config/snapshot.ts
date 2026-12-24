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
  FailoverRecord,
  IConfiguration,
  ISnapshot,
  SnapShotData,
  SnapshotRecord,
} from './interface';
import { encodeSnapshotRecord, decodeSnapshotRecord } from './snapshot_record';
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

interface RawBackup {
  known: boolean;
  exists: boolean;
  content?: string;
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
    const filepath = this.getSnapshotFile(key);
    try {
      const exists = await fs.exists(filepath);
      if (exists) {
        return await fs.readFile(filepath, 'utf8');
      }
    } catch (err) {
      (err as Error).name = 'SnapshotReadError';
      this.emit('error', err);
    }
    return null;
  }

  async getSnapshotRecord(key: string): Promise<SnapshotRecord | null> {
    const sidecar = await this.readSidecar(key);
    if (sidecar !== null) {
      return sidecar;
    }
    const raw = await this.get(key);
    return raw === null ? null : { content: raw };
  }

  async save(key: string, value: string | null | undefined): Promise<void> {
    const filepath = this.getSnapshotFile(key);
    // An empty string is valid snapshot content (spec §5); only null/undefined deletes
    if (value === null || value === undefined) {
      await this.delete(key);
      return;
    }
    const previousRaw = await this.backupRaw(filepath);
    const written = await this.writeAtomic(filepath, value, key, value);
    if (!written) {
      return;
    }
    // Direct raw writes carry no encryptedDataKey, so discard any stale sidecar.
    const sidecarError = await this.removePath(this.getEncryptedDataKeySnapshotFile(key));
    if (sidecarError) {
      await this.restoreRaw(filepath, previousRaw);
      this.emitDeleteError(sidecarError, key);
    }
  }

  async saveSnapshotRecord(key: string, record: SnapshotRecord): Promise<void> {
    const filepath = this.getSnapshotFile(key);
    const sidecarPath = this.getEncryptedDataKeySnapshotFile(key);
    const previousRaw = await this.backupRaw(filepath);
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
      await this.restoreRaw(filepath, previousRaw);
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

  async getFailoverRecord(key: string): Promise<FailoverRecord | null> {
    const filepath = this.getFailoverFile(key);
    try {
      const stat = await fs.stat(filepath);
      if (!stat.isFile()) {
        return null;
      }
      const content = await fs.readFile(filepath, 'utf8');
      const keyFile = this.getEncryptedDataKeyFailoverFile(key);
      let encryptedDataKey: string | undefined;
      let keyMtime: number | null = null;
      try {
        const keyStat = await fs.stat(keyFile);
        if (keyStat.isFile()) {
          keyMtime = keyStat.mtimeMs;
          const trimmed = (await fs.readFile(keyFile, 'utf8')).trim();
          if (trimmed.length > 0) {
            encryptedDataKey = trimmed;
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          (err as Error).name = 'FailoverReadError';
          this.emit('error', err);
        }
      }
      const record: FailoverRecord = {
        content,
        mtime: stat.mtimeMs,
        changeToken: `${stat.mtimeMs}:${keyMtime ?? 'none'}`,
      };
      if (encryptedDataKey !== undefined) {
        record.encryptedDataKey = encryptedDataKey;
      }
      return record;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        (err as Error).name = 'FailoverReadError';
        this.emit('error', err);
      }
    }
    return null;
  }

  async delete(key: string): Promise<void> {
    const paths = [this.getSnapshotFile(key), this.getEncryptedDataKeySnapshotFile(key)];
    let firstError: unknown = null;
    for (const filepath of paths) {
      const err = await this.removePath(filepath);
      if (err && firstError === null) {
        firstError = err;
      }
    }
    if (firstError !== null) {
      this.emitDeleteError(firstError, key);
    }
  }

  async batchSave(arr: Array<SnapShotData>): Promise<void> {
    assert(is.array(arr), '[diamond#Snapshot] batchSave(arr) arr should be an Array.');
    await Promise.all(arr.map(({ key, value }) => this.save(key, value)));
  }

  private async readSidecar(key: string): Promise<SnapshotRecord | null> {
    const filepath = this.getEncryptedDataKeySnapshotFile(key);
    try {
      const exists = await fs.exists(filepath);
      if (!exists) {
        return null;
      }
      const raw = await fs.readFile(filepath, 'utf8');
      const record = decodeSnapshotRecord(raw);
      if (record === null) {
        const err = new Error(`Invalid snapshot sidecar for key=${key}`);
        err.name = 'SnapshotReadError';
        this.emit('error', err);
      }
      return record;
    } catch (err) {
      (err as Error).name = 'SnapshotReadError';
      this.emit('error', err);
      return null;
    }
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

  private async backupRaw(filepath: string): Promise<RawBackup> {
    try {
      const exists = await fs.exists(filepath);
      if (!exists) {
        return { known: true, exists: false };
      }
      return { known: true, exists: true, content: await fs.readFile(filepath, 'utf8') };
    } catch (_) {
      return { known: false, exists: false };
    }
  }

  private async restoreRaw(filepath: string, backup: RawBackup): Promise<void> {
    if (!backup.known) {
      return;
    }
    try {
      if (!backup.exists) {
        await rimraf(filepath);
        return;
      }
      const tmpPath = `${filepath}.${process.pid}.${++this.writeSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await mkdirp(path.dirname(filepath));
      await fs.writeFile(tmpPath, backup.content ?? '');
      await fs.rename(tmpPath, filepath);
    } catch (_) {
      // Best effort rollback; the sidecar remains the authoritative paired record.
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

  private getEncryptedDataKeyFailoverFile(key: string): string {
    return path.join(this.cacheDir, 'encrypted-data-key', 'failover', key);
  }
}
