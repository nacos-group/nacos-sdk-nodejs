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
  FailoverRecord,
  ISnapshot,
  SnapshotRecord,
} from '../../packages/client/src/config/interface';

let memorySnapshotSeq = 0;

/**
 * In-memory snapshot store. Each instance gets a unique cacheDir so the shared
 * snapshot lock keys never collide across test instances.
 */
export class MemorySnapshot implements ISnapshot {
  cacheDir = `/tmp/nacos-memory-snapshot-${process.pid}-${++memorySnapshotSeq}`;
  snapshots = new Map<string, string>();
  records = new Map<string, SnapshotRecord>();
  failovers = new Map<
    string,
    {
      content: string;
      mtime: number;
      encryptedDataKey?: string;
      keyMtime: number | null;
      keyRevision: number;
      changeToken: string;
    }
  >();
  failSave: ((key: string, value: string) => unknown) | null = null;
  errors: unknown[] = [];
  on(): this {
    return this;
  }
  async get(key: string): Promise<string | null> {
    return this.snapshots.has(key) ? this.snapshots.get(key)! : null;
  }
  async getSnapshotRecord(key: string): Promise<SnapshotRecord | null> {
    const record = this.records.get(key);
    if (record) {
      return { ...record };
    }
    const raw = this.snapshots.get(key);
    return raw === undefined ? null : { content: raw };
  }
  async save(key: string, value: string | null | undefined): Promise<void> {
    if (value === null || value === undefined) {
      this.snapshots.delete(key);
      this.records.delete(key);
      return;
    }
    const err = this.failSave ? this.failSave(key, value) : null;
    if (err) throw err;
    this.snapshots.set(key, value);
    this.records.delete(key);
  }
  async saveSnapshotRecord(key: string, record: SnapshotRecord): Promise<void> {
    const err = this.failSave ? this.failSave(key, record.content) : null;
    if (err) throw err;
    const stored: SnapshotRecord = { content: record.content };
    if (record.encryptedDataKey) {
      stored.encryptedDataKey = record.encryptedDataKey;
    }
    this.records.set(key, stored);
    this.snapshots.set(key, record.content);
  }
  async delete(key: string): Promise<void> {
    this.snapshots.delete(key);
    this.records.delete(key);
  }
  async batchSave(arr: Array<{ key: string; value?: string }>): Promise<void> {
    for (const { key, value } of arr) await this.save(key, value);
  }
  async getFailover(key: string): Promise<string | null> {
    const f = this.failovers.get(key);
    return f ? f.content : null;
  }
  async getFailoverMtime(key: string): Promise<number | null> {
    const f = this.failovers.get(key);
    return f ? f.mtime : null;
  }
  async getFailoverRecord(key: string): Promise<FailoverRecord | null> {
    const f = this.failovers.get(key);
    if (!f) return null;
    const record: FailoverRecord = {
      content: f.content,
      mtime: f.mtime,
      changeToken: f.changeToken,
    };
    if (f.encryptedDataKey !== undefined) {
      record.encryptedDataKey = f.encryptedDataKey;
    }
    return record;
  }
  setFailover(key: string, content: string, mtime = 1): void {
    const existing = this.failovers.get(key);
    this.storeFailover(key, {
      content,
      mtime,
      encryptedDataKey: existing?.encryptedDataKey,
      keyMtime: existing?.keyMtime ?? null,
      keyRevision: existing?.keyRevision ?? 0,
    });
  }
  setFailoverDataKey(key: string, encryptedDataKey: string, keyMtime = 100): void {
    const existing = this.failovers.get(key);
    if (!existing) return;
    const trimmed = encryptedDataKey.trim();
    this.storeFailover(key, {
      ...existing,
      encryptedDataKey: trimmed.length > 0 ? trimmed : undefined,
      keyMtime: trimmed.length > 0 ? keyMtime : null,
      keyRevision: existing.keyRevision + 1,
    });
  }
  removeFailoverDataKey(key: string): void {
    const existing = this.failovers.get(key);
    if (!existing) return;
    this.storeFailover(key, {
      ...existing,
      encryptedDataKey: undefined,
      keyMtime: null,
      keyRevision: existing.keyRevision + 1,
    });
  }
  removeFailover(key: string): void {
    this.failovers.delete(key);
  }
  private storeFailover(
    key: string,
    state: {
      content: string;
      mtime: number;
      encryptedDataKey?: string;
      keyMtime: number | null;
      keyRevision: number;
    },
  ): void {
    const changeToken = `${state.mtime}:${state.keyMtime ?? 'none'}:${state.keyRevision}`;
    this.failovers.set(key, { ...state, changeToken });
  }
}
