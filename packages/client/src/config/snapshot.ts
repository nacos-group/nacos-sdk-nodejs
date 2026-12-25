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
import { trimJavaWhitespace } from './java_whitespace';
import * as crypto from 'crypto';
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

const FAILOVER_READ_ATTEMPTS = 3;
const FAILOVER_GENERATION_MARKER = '__nacos_failover_generation_v1__';

interface FailoverFileState {
  present: boolean;
  content: string;
  mtime: number | null;
}

interface FailoverGeneration {
  contentHash: string;
  encryptedDataKeyHash: string | null;
}

function failoverHash(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function toFailoverReadError(error: unknown, key: string): Error {
  const wrapped =
    error instanceof Error
      ? error
      : new Error(`failed to read failover record for key=${key}: ${String(error)}`);
  wrapped.name = 'FailoverReadError';
  return wrapped;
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
    const contentPath = this.getFailoverFile(key);
    const keyPath = this.getEncryptedDataKeyFailoverFile(key);
    let lastError: unknown = null;
    for (let attempt = 0; attempt < FAILOVER_READ_ATTEMPTS; attempt += 1) {
      try {
        const generationBefore = await this.readFailoverGeneration(key);
        const first = await this.readFailoverPair(contentPath, keyPath);
        const second = await this.readFailoverPair(contentPath, keyPath);
        const generationAfter = await this.readFailoverGeneration(key);
        if (
          !this.sameFailoverFile(first.content, second.content) ||
          !this.sameFailoverFile(first.key, second.key)
        ) {
          lastError = new Error(`failover record for key=${key} changed between reads`);
          continue;
        }
        const hasGeneration = generationBefore !== null || generationAfter !== null;
        if (
          hasGeneration &&
          (generationBefore === null ||
            generationAfter === null ||
            !this.sameFailoverGeneration(generationBefore, generationAfter))
        ) {
          lastError = new Error(`failover generation for key=${key} changed between reads`);
          continue;
        }
        if (!second.content.present) {
          if (hasGeneration) {
            lastError = new Error(
              `failover content for key=${key} is absent while its generation manifest is present`,
            );
            continue;
          }
          return null;
        }
        const trimmedKey = second.key.present ? trimJavaWhitespace(second.key.content) : '';
        const encryptedDataKey = trimmedKey.length > 0 ? trimmedKey : undefined;
        if (hasGeneration && generationAfter !== null) {
          const keyHash = encryptedDataKey ? failoverHash(encryptedDataKey) : null;
          if (
            generationAfter.contentHash !== failoverHash(second.content.content) ||
            generationAfter.encryptedDataKeyHash !== keyHash
          ) {
            lastError = new Error(
              `failover record for key=${key} does not match its generation manifest`,
            );
            continue;
          }
        }
        const record: FailoverRecord = {
          content: second.content.content,
          mtime: second.content.mtime ?? 0,
          changeToken: this.buildFailoverChangeToken(
            second.content.content,
            second.key.present,
            encryptedDataKey,
          ),
        };
        if (encryptedDataKey !== undefined) {
          record.encryptedDataKey = encryptedDataKey;
        }
        return record;
      } catch (err) {
        lastError = err;
      }
    }
    throw toFailoverReadError(
      lastError ?? new Error(`failed to read a stable failover record for key=${key}`),
      key,
    );
  }

  private async readFailoverPair(
    contentPath: string,
    keyPath: string,
  ): Promise<{ content: FailoverFileState; key: FailoverFileState }> {
    const content = await this.readFailoverFileState(contentPath);
    if (!content.present) {
      return { content, key: { present: false, content: '', mtime: null } };
    }
    const key = await this.readFailoverFileState(keyPath);
    return { content, key };
  }

  private async readFailoverFileState(filepath: string): Promise<FailoverFileState> {
    try {
      const stat = await fs.stat(filepath);
      if (!stat.isFile()) {
        return { present: false, content: '', mtime: null };
      }
      const content = await fs.readFile(filepath, 'utf8');
      return { present: true, content, mtime: stat.mtimeMs };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { present: false, content: '', mtime: null };
      }
      throw err;
    }
  }

  private async readFailoverGeneration(key: string): Promise<FailoverGeneration | null> {
    const state = await this.readFailoverFileState(this.getFailoverGenerationFile(key));
    if (!state.present) {
      return null;
    }
    const parsed = JSON.parse(state.content) as Record<string, unknown> | null;
    if (
      !parsed ||
      parsed[FAILOVER_GENERATION_MARKER] !== 1 ||
      typeof parsed.contentHash !== 'string' ||
      (parsed.encryptedDataKeyHash !== null && typeof parsed.encryptedDataKeyHash !== 'string')
    ) {
      throw new Error(`invalid failover generation manifest for key=${key}`);
    }
    return {
      contentHash: parsed.contentHash,
      encryptedDataKeyHash: parsed.encryptedDataKeyHash as string | null,
    };
  }

  private sameFailoverFile(left: FailoverFileState, right: FailoverFileState): boolean {
    return left.present === right.present && (!left.present || left.content === right.content);
  }

  private sameFailoverGeneration(left: FailoverGeneration, right: FailoverGeneration): boolean {
    return (
      left.contentHash === right.contentHash &&
      left.encryptedDataKeyHash === right.encryptedDataKeyHash
    );
  }

  private buildFailoverChangeToken(
    content: string,
    keyPresent: boolean,
    encryptedDataKey?: string,
  ): string {
    const keyToken = keyPresent
      ? encryptedDataKey
        ? `key:${failoverHash(encryptedDataKey)}`
        : 'key:blank'
      : 'key:absent';
    return `v1:${failoverHash(content)}:${keyToken}`;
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

  private getFailoverGenerationFile(key: string): string {
    return path.join(this.cacheDir, 'failover-generation', key);
  }
}
