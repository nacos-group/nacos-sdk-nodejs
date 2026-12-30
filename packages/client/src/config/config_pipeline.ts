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

import { NacosAuthError, NacosConnectionError, NacosError, NacosErrorCode } from '../common/errors';
import { NamingTransportClient } from '../remote/rpc_transport_client';
import { ConfigFilter, ConfigFilterChain, isNonRetryableFilterError } from './config_filter';
import { ConfigContentSource, withSnapshotLock } from './disaster_recovery';
import { ChangedConfig, GrpcConfigProxy, ServerConfigRecord } from './grpc_config_proxy';
import { ConfigListener, FailoverRecord, ISnapshot } from './interface';
import { KeyedAsyncQueue } from './keyed_queue';
import { getMD5String } from './utils';

/** Interval of the periodic changed-config check (Config Pipeline Spec §6). */
export const CONFIG_PERIODIC_CHECK_INTERVAL_MS = 5000;
/** Interval of the full config sync (Config Pipeline Spec §6). */
export const CONFIG_FULL_SYNC_INTERVAL_MS = 180000;
/** Initial delay before retrying a failed notification (Config Pipeline Spec §9.3). */
export const CONFIG_RETRY_INITIAL_DELAY_MS = 1000;
/** Maximum delay between notification retries (Config Pipeline Spec §9.3). */
export const CONFIG_RETRY_MAX_DELAY_MS = 60000;
/** Threshold after which a listener is reported blocked (Config Pipeline Spec §9.4). */
export const CONFIG_LISTENER_BLOCKED_MS = 60000;

/** Local content source reported when a read is served without the server. */
export interface LocalReadInfo {
  dataId: string;
  group: string;
  namespace: string;
  source: 'failover' | 'snapshot';
}

/** Timer abstraction so pipeline tests can drive timers deterministically. */
export interface ConfigPipelineTimers {
  setTimeout(callback: () => void, ms: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
}

/** Options for constructing a {@link ConfigPipeline}. */
export interface ConfigPipelineOptions {
  transport: NamingTransportClient;
  proxy: GrpcConfigProxy;
  snapshot: ISnapshot;
  /** Raw tenant value (including ''), used unchanged in requests. */
  namespace: string;
  snapshotKey: (dataId: string, group: string) => string;
  onError: (error: unknown) => void;
  onLocalRead: (info: LocalReadInfo) => void;
  logger: {
    info(...a: unknown[]): void;
    warn(...a: unknown[]): void;
    error(...a: unknown[]): void;
  };
  timers?: ConfigPipelineTimers;
}

/** Transformed content retained only for a listener whose callback failed for the current version. */
interface RetryDelivery {
  readonly version: number;
  readonly content: string;
  readonly deliveredMd5: string;
  readonly deliveredKey: string;
}

/** Per-listener delivery progress and lifecycle state. */
interface ListenerState {
  readonly fn: ConfigListener;
  deliveredMd5: string | null;
  deliveredKey: string | null;
  inProgress: boolean;
  blockedTimer: NodeJS.Timeout | null;
  removed: boolean;
  retryPayload: RetryDelivery | null;
}

/** One in-flight filter transform for a committed entry version. */
interface DeliveryAttempt {
  readonly version: number;
  readonly token: number;
  readonly controller: AbortController;
}

/** Raw effective record before filter transformation. */
interface RawConfigRecord {
  content: string | null;
  encryptedDataKey?: string;
  md5: string;
  type?: string;
  source: ConfigContentSource;
}

/** Result selected while holding the snapshot lock for `getConfig`. */
type ConfigReadSelection =
  | { kind: 'missing' }
  | { kind: 'failover'; content: string; encryptedDataKey?: string }
  | { kind: 'snapshot'; content: string; encryptedDataKey?: string; error: unknown }
  | { kind: 'server'; content: string; encryptedDataKey?: string };

/** Subscription state for one dataId/group/tenant key. */
interface ConfigEntry {
  readonly key: string;
  readonly dataId: string;
  readonly group: string;
  readonly tenant: string;
  readonly snapshotKey: string;
  record: RawConfigRecord | null;
  version: number;
  consistentWithServer: boolean;
  usingFailover: boolean;
  failoverRecoveryPending: boolean;
  failoverReadPending: boolean;
  failoverMtime: number | null;
  failoverChangeToken: string | null;
  deliveryKey: string | null;
  listenMd5: string | null;
  listeners: ListenerState[];
  querySeq: number;
  syncSeq: number;
  retryTimer: NodeJS.Timeout | null;
  retryDelayMs: number;
  nonRetryableVersion: number | null;
  attempt: DeliveryAttempt | null;
  attemptToken: number;
}

/** MD5 of a raw content value; a missing config maps to an empty string. */
export function rawContentMd5(content: string | null): string {
  return content === null ? '' : getMD5String(content);
}

function deliveryKeyFor(md5: string, encryptedDataKey?: string): string {
  return encryptedDataKey ? `${md5}:${getMD5String(`edk:${encryptedDataKey}`)}` : md5;
}

/** Normalizes push tenant values so '' and 'public' identify the same namespace. */
function normalizeTenant(tenant: string | undefined): string {
  return !tenant || tenant === 'public' ? 'public' : tenant;
}

/**
 * Runs the Config pipeline read path: failover > server > snapshot, with an
 * atomic snapshot record written for every successful server fetch and filter
 * transforms applied only to the returned value (Config Pipeline Spec §5, §11).
 */
export class ConfigPipeline {
  private readonly _transport: NamingTransportClient;
  private readonly _proxy: GrpcConfigProxy;
  private readonly _snapshot: ISnapshot;
  private readonly _namespace: string;
  private readonly _snapshotKey: (dataId: string, group: string) => string;
  private readonly _onError: (error: unknown) => void;
  private readonly _onLocalRead: (info: LocalReadInfo) => void;
  private readonly _logger: ConfigPipelineOptions['logger'];
  private readonly _timers: ConfigPipelineTimers;
  private readonly _filters = new ConfigFilterChain();
  private readonly _entries = new Map<string, ConfigEntry>();
  private readonly _queue = new KeyedAsyncQueue();
  private readonly _listenQueue = new KeyedAsyncQueue();
  private readonly _activeControllers = new Set<AbortController>();
  private readonly _pushListener: (evt: {
    dataId: string;
    group: string;
    tenant?: string;
    epoch?: number;
  }) => void;
  private _closed = false;
  private _unsubscribeConnection: (() => void) | null = null;
  private _periodicTimer: NodeJS.Timeout | null = null;
  private _fullSyncTimer: NodeJS.Timeout | null = null;

  constructor(options: ConfigPipelineOptions) {
    this._transport = options.transport;
    this._proxy = options.proxy;
    this._snapshot = options.snapshot;
    this._namespace = options.namespace;
    this._snapshotKey = options.snapshotKey;
    this._onError = options.onError;
    this._onLocalRead = options.onLocalRead;
    this._logger = options.logger;
    this._timers = options.timers ?? {
      setTimeout: (callback, ms) => {
        const handle = setTimeout(callback, ms);
        handle.unref?.();
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle),
    };
    this._pushListener = (evt) => {
      this._onConfigPush(evt);
    };
    this._unsubscribeConnection = options.transport.onConnectionChange((event) => {
      if (this._closed) return;
      if (event.type === 'disconnected') {
        this._onDisconnected();
      } else if (event.type === 'connected') {
        void this._onConnected().catch((err) => this._reportError(err));
      }
    });
    this._proxy.on('configChanged', this._pushListener);
  }

  /** Registers a response filter; ignored after the pipeline is closed. */
  addConfigFilter(filter: ConfigFilter): void {
    if (this._closed) return;
    this._filters.add(filter);
  }

  /**
   * Subscribes a listener to a config. The first listener seeds the entry through
   * the read path; later listeners receive the current effective record.
   */
  subscribe(dataId: string, group: string, listener: ConfigListener): void {
    if (this._closed) return;
    const key = this._entryKey(dataId, group);
    const existing = this._entries.get(key);
    const listenerState: ListenerState = {
      fn: listener,
      deliveredMd5: null,
      deliveredKey: null,
      inProgress: false,
      blockedTimer: null,
      removed: false,
      retryPayload: null,
    };
    if (existing) {
      existing.listeners.push(listenerState);
      this._scheduleDelivery(existing);
      return;
    }
    const entry: ConfigEntry = {
      key,
      dataId,
      group,
      tenant: this._namespace,
      snapshotKey: this._snapshotKey(dataId, group),
      record: null,
      version: 0,
      consistentWithServer: false,
      usingFailover: false,
      failoverRecoveryPending: false,
      failoverReadPending: false,
      failoverMtime: null,
      failoverChangeToken: null,
      deliveryKey: null,
      listenMd5: null,
      listeners: [listenerState],
      querySeq: 0,
      syncSeq: 0,
      retryTimer: null,
      retryDelayMs: CONFIG_RETRY_INITIAL_DELAY_MS,
      nonRetryableVersion: null,
      attempt: null,
      attemptToken: 0,
    };
    this._entries.set(key, entry);
    this._ensureTimersOnEntryAdded();
    void this._seedEntry(entry).catch((err) => {
      if (!this._closed) this._reportError(err);
    });
  }

  /**
   * Removes one listener, or all listeners when omitted. Removing the last listener
   * discards the entry and queues the remote un-listen request.
   */
  unSubscribe(dataId: string, group: string, listener?: ConfigListener): void {
    const key = this._entryKey(dataId, group);
    const entry = this._entries.get(key);
    if (!entry) return;

    if (listener) {
      const state = entry.listeners.find((candidate) => candidate.fn === listener);
      if (!state) return;
      state.removed = true;
      if (state.blockedTimer) {
        this._timers.clearTimeout(state.blockedTimer);
        state.blockedTimer = null;
      }
      entry.listeners = entry.listeners.filter((candidate) => candidate !== state);
    } else {
      for (const state of entry.listeners) {
        state.removed = true;
        if (state.blockedTimer) {
          this._timers.clearTimeout(state.blockedTimer);
          state.blockedTimer = null;
        }
      }
      entry.listeners = [];
    }

    if (entry.listeners.length === 0) {
      this._entries.delete(key);
      this._resetRetry(entry);
      if (entry.attempt) {
        entry.attempt.controller.abort();
        entry.attempt = null;
      }
      void this._listenQueue
        .run(key, async () => {
          if (this._closed) return;
          try {
            await this._proxy.batchListen(
              [
                {
                  dataId,
                  group,
                  tenant: entry.tenant,
                  md5: entry.record?.md5 ?? '',
                },
              ],
              false,
            );
          } catch (err) {
            if (this._closed) return;
            this._logger.warn('[ConfigPipeline] un-listen failed: %s', (err as Error).message);
          }
        })
        // The queue task already logs un-listen failures; drop any unexpected rejection.
        .catch(() => {});
      if (this._entries.size === 0) {
        this._stopSyncTimers();
      }
      return;
    }

    const record = entry.record;
    if (
      record !== null &&
      !entry.listeners.some((state) => state.deliveredKey !== entry.deliveryKey)
    ) {
      if (entry.retryTimer) {
        this._timers.clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
      }
    }
  }

  /** Fetches a config, falling back to failover and then the local snapshot. */
  async getConfig(dataId: string, group: string): Promise<string | null> {
    this._assertOpen();
    const key = this._snapshotKey(dataId, group);
    let selection: ConfigReadSelection;
    try {
      selection = await withSnapshotLock(this._snapshot, key, async () => {
        this._assertOpen();
        const failover = await this._snapshot.getFailoverRecord(key);
        this._assertOpen();
        if (failover !== null) {
          return {
            kind: 'failover',
            content: failover.content,
            encryptedDataKey: failover.encryptedDataKey,
          };
        }

        const previous = await this._snapshot.getSnapshotRecord(key);
        this._assertOpen();
        let raw: ServerConfigRecord | null;
        try {
          const result = await this._proxy.queryWithEpoch(dataId, group, this._namespace);
          this._assertOpen();
          if (result.epoch !== this._currentEpoch()) {
            throw new NacosConnectionError(
              '[ConfigPipeline] query result came from a stale connection epoch',
            );
          }
          raw = result.record;
          this._assertOpen();

          const staleAfterIo = () => {
            const epochInvalid = result.epoch !== this._currentEpoch();
            if (!epochInvalid && !this._closed) return null;
            return { epochInvalid };
          };
          if (raw === null) {
            await this._deleteSnapshot(key);
          } else {
            await this._saveSnapshot(key, raw.content, raw.encryptedDataKey);
          }
          const invalidated = staleAfterIo();
          if (invalidated) {
            await this._restoreSnapshot(key, previous);
            this._assertOpen();
            throw new NacosConnectionError(
              '[ConfigPipeline] query result came from a stale connection epoch',
            );
          }
          this._assertOpen();
          return raw === null
            ? { kind: 'missing' as const }
            : {
                kind: 'server' as const,
                content: raw.content,
                encryptedDataKey: raw.encryptedDataKey,
              };
        } catch (err) {
          this._assertOpen();
          if (err instanceof NacosAuthError) {
            throw err;
          }
          const cached = await this._snapshot.getSnapshotRecord(key);
          this._assertOpen();
          if (cached === null) {
            throw err;
          }
          return {
            kind: 'snapshot' as const,
            content: cached.content,
            encryptedDataKey: cached.encryptedDataKey,
            error: err,
          };
        }
      });
    } catch (err) {
      // A pending read rejects on close instead of returning a late result.
      if (this._closed) throw this._closedError();
      throw err;
    }
    this._assertOpen();
    if (selection.kind === 'missing') {
      return null;
    }
    if (selection.kind === 'failover') {
      this._emitLocalRead(dataId, group, 'failover');
      return await this._transformResponse({
        dataId,
        group,
        source: 'failover',
        content: selection.content,
        encryptedDataKey: selection.encryptedDataKey,
      });
    }
    if (selection.kind === 'snapshot') {
      this._reportError(selection.error);
      this._emitLocalRead(dataId, group, 'snapshot');
      return await this._transformResponse({
        dataId,
        group,
        source: 'snapshot',
        content: selection.content,
        encryptedDataKey: selection.encryptedDataKey,
      });
    }
    return await this._transformResponse({
      dataId,
      group,
      source: 'server',
      content: selection.content,
      encryptedDataKey: selection.encryptedDataKey,
    });
  }

  /** Removes a config and its snapshot when the server confirms removal. */
  async remove(dataId: string, group: string): Promise<boolean> {
    this._assertOpen();
    const key = this._snapshotKey(dataId, group);
    const entryKey = this._entryKey(dataId, group);
    // Invalidate in-flight query commits that started before this remove begins.
    this._bumpQuerySeq(entryKey);
    try {
      return await withSnapshotLock(this._snapshot, key, async () => {
        this._assertOpen();
        const removed = await this._proxy.remove(dataId, group, this._namespace);
        this._assertOpen();
        if (removed !== true) {
          return false;
        }
        await this._deleteSnapshot(key);
        this._assertOpen();
        // Queries that started while remove was in flight must not resurrect the snapshot.
        this._bumpQuerySeq(entryKey);
        return true;
      });
    } catch (err) {
      if (this._closed) throw this._closedError();
      throw err;
    }
  }

  /**
   * Publishes a config after running the `onPublish` filter hooks. Resolves
   * true on success and propagates server or filter failures.
   */
  async publishSingle(
    dataId: string,
    group: string,
    content: string,
    type?: string,
  ): Promise<boolean> {
    return await this._publish(dataId, group, content, type, undefined);
  }

  /**
   * Publishes a config with an expected MD5 after running the `onPublish`
   * filter hooks. Resolves false when the server reports a CAS conflict.
   */
  async publishConfigCas(
    dataId: string,
    group: string,
    content: string,
    casMd5: string,
    type?: string,
  ): Promise<boolean> {
    return await this._publish(dataId, group, content, type, casMd5);
  }

  /** Stops the pipeline, cancels pending work and releases filters. */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._proxy.off('configChanged', this._pushListener);
    this._unsubscribeConnection?.();
    this._unsubscribeConnection = null;
    this._stopSyncTimers();
    for (const entry of this._entries.values()) {
      if (entry.retryTimer) {
        this._timers.clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
      }
      if (entry.attempt) {
        entry.attempt.controller.abort();
        entry.attempt = null;
      }
      for (const listener of entry.listeners) {
        listener.removed = true;
        if (listener.blockedTimer) {
          this._timers.clearTimeout(listener.blockedTimer);
          listener.blockedTimer = null;
        }
      }
    }
    this._entries.clear();
    for (const controller of this._activeControllers) {
      controller.abort();
    }
    this._activeControllers.clear();
    this._filters.close((err) => this._reportError(err));
  }

  private _entryKey(dataId: string, group: string): string {
    return `${dataId}@@${group}`;
  }

  private _closedError(): NacosConnectionError {
    return new NacosConnectionError('[ConfigPipeline] client is closed');
  }

  private _assertOpen(): void {
    if (this._closed) {
      throw this._closedError();
    }
  }

  /** Routes errors to the caller callback without letting it break pipeline state. */
  private _reportError(error: unknown): void {
    try {
      this._onError(error);
    } catch (reportError) {
      this._logger.error(
        '[ConfigPipeline] onError callback failed: %s',
        reportError instanceof Error ? reportError.message : String(reportError),
      );
    }
  }

  private _bumpQuerySeq(entryKey: string): void {
    const entry = this._entries.get(entryKey);
    if (entry) entry.querySeq += 1;
  }

  private _isActive(entry: ConfigEntry): boolean {
    return !this._closed && this._entries.get(entry.key) === entry && entry.listeners.length > 0;
  }

  private _currentEpoch(): number {
    const epoch = (this._transport as unknown as { epoch?: unknown }).epoch;
    return typeof epoch === 'number' ? epoch : 0;
  }

  private _isCurrentQuery(entry: ConfigEntry, seq: number, epoch: number): boolean {
    return (
      !this._closed &&
      this._isActive(entry) &&
      !entry.usingFailover &&
      !entry.failoverReadPending &&
      entry.querySeq === seq &&
      this._currentEpoch() === epoch
    );
  }

  private _asRaw(server: ServerConfigRecord, source: 'server'): RawConfigRecord {
    return {
      content: server.content,
      encryptedDataKey: server.encryptedDataKey,
      md5: server.md5,
      type: server.type,
      source,
    };
  }

  private _snapshotRecord(content: string, encryptedDataKey?: string): RawConfigRecord {
    return {
      content,
      encryptedDataKey,
      md5: rawContentMd5(content),
      source: 'snapshot',
    };
  }

  private _failoverRecord(record: FailoverRecord): RawConfigRecord {
    return {
      content: record.content,
      encryptedDataKey: record.encryptedDataKey,
      md5: rawContentMd5(record.content),
      source: 'failover',
    };
  }

  private _commitRecord(
    entry: ConfigEntry,
    record: RawConfigRecord,
    consistentWithServer: boolean,
  ): void {
    if (record.source === 'server' || record.source === 'failover') {
      entry.failoverRecoveryPending = false;
    }
    if (record.source === 'failover') {
      entry.failoverReadPending = false;
    }
    entry.record = record;
    entry.deliveryKey = deliveryKeyFor(record.md5, record.encryptedDataKey);
    entry.version += 1;
    for (const listener of entry.listeners) {
      listener.retryPayload = null;
    }
    entry.listenMd5 = null;
    entry.consistentWithServer = consistentWithServer;
    entry.syncSeq += 1;
    this._resetRetry(entry);
    if (entry.attempt) {
      entry.attempt.controller.abort();
      entry.attempt = null;
    }
  }

  private _resetRetry(entry: ConfigEntry): void {
    if (entry.retryTimer) {
      this._timers.clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    entry.retryDelayMs = CONFIG_RETRY_INITIAL_DELAY_MS;
    entry.nonRetryableVersion = null;
  }

  private async _seedEntry(entry: ConfigEntry): Promise<void> {
    try {
      await withSnapshotLock(this._snapshot, entry.snapshotKey, async () => {
        if (!this._isActive(entry)) return;
        let failover: FailoverRecord | null;
        try {
          failover = await this._snapshot.getFailoverRecord(entry.snapshotKey);
        } catch (err) {
          await this._markFailoverReadPending(entry, err);
          return;
        }
        if (!this._isActive(entry)) return;
        if (failover !== null) {
          let committed = false;
          await this._queue.run(entry.key, async () => {
            if (!this._isActive(entry)) return;
            entry.usingFailover = true;
            entry.failoverMtime = failover.mtime;
            entry.failoverChangeToken = failover.changeToken;
            this._commitRecord(entry, this._failoverRecord(failover), false);
            this._emitLocalRead(entry.dataId, entry.group, 'failover');
            committed = true;
          });
          if (committed) this._scheduleDelivery(entry);
          return;
        }

        const startEpoch = this._currentEpoch();
        entry.syncSeq += 1;
        const seq = ++entry.querySeq;
        let result: { record: ServerConfigRecord | null; epoch: number };
        try {
          result = await this._proxy.queryWithEpoch(entry.dataId, entry.group, entry.tenant);
        } catch (err) {
          if (this._closed) return;
          if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
          entry.syncSeq += 1;
          if (err instanceof NacosAuthError) {
            await this._queue.run(entry.key, async () => {
              if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
              entry.consistentWithServer = false;
              this._reportError(err);
            });
            return;
          }
          const cached = await this._snapshot.getSnapshotRecord(entry.snapshotKey);
          if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
          if (cached !== null) {
            let committed = false;
            await this._queue.run(entry.key, async () => {
              if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
              this._commitRecord(
                entry,
                { ...this._snapshotRecord(cached.content, cached.encryptedDataKey) },
                false,
              );
              this._reportError(err);
              this._emitLocalRead(entry.dataId, entry.group, 'snapshot');
              committed = true;
            });
            if (committed) this._scheduleDelivery(entry);
          } else {
            await this._queue.run(entry.key, async () => {
              if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
              entry.consistentWithServer = false;
              this._reportError(err);
            });
          }
          return;
        }
        if (!this._isCurrentQuery(entry, seq, result.epoch)) {
          return;
        }
        const committed = await this._applyServerRecordLocked(
          entry,
          result.record,
          true,
          seq,
          result.epoch,
        );
        if (committed) {
          this._scheduleDelivery(entry);
          this._ensureListen(entry);
        }
      });
    } catch (err) {
      if (!this._closed) this._reportError(err);
    }
  }

  /**
   * Applies a server record while the caller already holds the entry's snapshot lock.
   * Returns true only when the newest active non-failover query still owns the entry
   * after the snapshot await and the state commit (Config Pipeline Spec §6, §10).
   */
  private async _applyServerRecordLocked(
    entry: ConfigEntry,
    raw: ServerConfigRecord | null,
    consistent: boolean,
    seq: number,
    epoch: number,
  ): Promise<boolean> {
    const isCurrent = () => this._isCurrentQuery(entry, seq, epoch);
    if (!isCurrent()) return false;
    const previous = await this._snapshot.getSnapshotRecord(entry.snapshotKey);
    if (!isCurrent()) return false;
    if (raw === null) {
      await this._deleteSnapshot(entry.snapshotKey);
    } else {
      await this._saveSnapshot(entry.snapshotKey, raw.content, raw.encryptedDataKey);
    }
    if (!isCurrent()) {
      await this._restoreSnapshot(entry.snapshotKey, previous);
      return false;
    }
    let committed = false;
    await this._queue.run(entry.key, async () => {
      if (!isCurrent()) return;
      this._commitRecord(
        entry,
        raw === null ? { content: null, md5: '', source: 'server' } : this._asRaw(raw, 'server'),
        consistent,
      );
      committed = true;
    });
    if (!committed) {
      await this._restoreSnapshot(entry.snapshotKey, previous);
    }
    return committed;
  }

  private async _applyServerRecord(
    entry: ConfigEntry,
    raw: ServerConfigRecord | null,
    consistent: boolean,
    seq: number,
    epoch: number,
  ): Promise<boolean> {
    try {
      return await withSnapshotLock(this._snapshot, entry.snapshotKey, async () =>
        this._applyServerRecordLocked(entry, raw, consistent, seq, epoch),
      );
    } catch (err) {
      if (!this._closed) this._reportError(err);
      return false;
    }
  }

  private _dueListeners(entry: ConfigEntry): ListenerState[] {
    return entry.listeners.filter(
      (listener) =>
        !listener.removed && !listener.inProgress && listener.deliveredKey !== entry.deliveryKey,
    );
  }

  private _hasCallableDueListener(entry: ConfigEntry): boolean {
    return entry.record !== null && this._dueListeners(entry).length > 0;
  }

  private _hasPendingRetry(entry: ConfigEntry): boolean {
    return entry.listeners.some(
      (listener) =>
        !listener.removed &&
        !listener.inProgress &&
        listener.deliveredKey !== entry.deliveryKey &&
        listener.retryPayload?.version === entry.version,
    );
  }

  private _scheduleDelivery(entry: ConfigEntry): void {
    if (this._closed || !this._isActive(entry) || entry.failoverReadPending) return;
    const record = entry.record;
    if (record === null) return;
    if (entry.retryTimer !== null) return; // retry timer owns pending work
    if (entry.attempt && entry.attempt.version === entry.version) return;
    const due = this._dueListeners(entry);
    if (due.length === 0) return;
    if (record.content === null) {
      this._deliverDeletion(entry);
      return;
    }
    const pendingRetries = due.filter(
      (listener) => listener.retryPayload?.version === entry.version,
    );
    const needsTransform = due.some((listener) => listener.retryPayload?.version !== entry.version);
    for (const listener of pendingRetries) {
      const payload = listener.retryPayload!;
      this._invokeListener(
        entry,
        listener,
        payload.content,
        payload.deliveredMd5,
        payload.deliveredKey,
      );
    }
    if (!needsTransform || entry.nonRetryableVersion === entry.version) return;
    this._startAttempt(entry);
  }

  private _deliverDeletion(entry: ConfigEntry): void {
    const record = entry.record!;
    const due = entry.listeners.filter(
      (listener) =>
        !listener.removed && !listener.inProgress && listener.deliveredMd5 !== record.md5,
    );
    for (const listener of due) {
      this._invokeListener(entry, listener, null, record.md5, entry.deliveryKey ?? '');
    }
  }

  private _startAttempt(entry: ConfigEntry): void {
    const record = entry.record!;
    const version = entry.version;
    const controller = new AbortController();
    const token = ++entry.attemptToken;
    entry.attempt = { version, token, controller };
    this._activeControllers.add(controller);
    void this._runAttempt(entry, record, version, token, controller).catch((err) => {
      if (!this._closed) this._reportError(err);
    });
  }

  private async _runAttempt(
    entry: ConfigEntry,
    record: RawConfigRecord,
    version: number,
    token: number,
    controller: AbortController,
  ): Promise<void> {
    let transformed: string;
    try {
      transformed = (
        await this._filters.runOnResponse(
          {
            dataId: entry.dataId,
            group: entry.group,
            namespace: entry.tenant,
            source: record.source,
            content: record.content as string,
            encryptedDataKey: record.encryptedDataKey,
          },
          controller.signal,
        )
      ).content;
    } catch (err) {
      this._activeControllers.delete(controller);
      if (
        !this._isActive(entry) ||
        entry.failoverReadPending ||
        entry.version !== version ||
        entry.attempt?.token !== token
      ) {
        return;
      }
      entry.attempt = null;
      if (isNonRetryableFilterError(err)) {
        entry.nonRetryableVersion = version;
        this._reportError(err);
        return;
      }
      this._reportError(err);
      this._armRetry(entry);
      return;
    }
    this._activeControllers.delete(controller);
    if (
      !this._isActive(entry) ||
      entry.failoverReadPending ||
      entry.version !== version ||
      entry.attempt?.token !== token
    ) {
      return;
    }
    entry.attempt = null;
    const durableMd5 = record.md5;
    const durableKey = deliveryKeyFor(record.md5, record.encryptedDataKey);
    const due = entry.listeners.filter(
      (listener) =>
        !listener.removed &&
        !listener.inProgress &&
        listener.deliveredKey !== durableKey &&
        listener.retryPayload?.version !== version,
    );
    for (const listener of due) {
      this._invokeListener(entry, listener, transformed, durableMd5, durableKey);
    }
  }

  private _invokeListener(
    entry: ConfigEntry,
    listener: ListenerState,
    content: string | null,
    deliveredMd5: string,
    deliveredKey: string,
  ): void {
    // A synchronous earlier callback can unsubscribe or close; recheck before any state change.
    if (
      this._closed ||
      !this._isActive(entry) ||
      listener.removed ||
      listener.inProgress ||
      !entry.listeners.includes(listener)
    ) {
      return;
    }
    const invokedVersion = entry.version;
    listener.inProgress = true;
    listener.blockedTimer = this._timers.setTimeout(() => {
      listener.blockedTimer = null;
      if (this._closed || !this._isActive(entry) || listener.removed || !listener.inProgress) {
        return;
      }
      this._reportError(
        new NacosError(
          `[ConfigPipeline] listener blocked for dataId=${entry.dataId}, group=${entry.group}`,
          { code: NacosErrorCode.LISTENER_BLOCKED },
        ),
      );
    }, CONFIG_LISTENER_BLOCKED_MS);
    const clearBlocked = () => {
      if (listener.blockedTimer) {
        this._timers.clearTimeout(listener.blockedTimer);
        listener.blockedTimer = null;
      }
    };
    const isStale = () =>
      this._closed ||
      !this._isActive(entry) ||
      listener.removed ||
      !entry.listeners.includes(listener);
    const onFulfilled = () => {
      clearBlocked();
      if (isStale()) return;
      listener.inProgress = false;
      listener.retryPayload = null;
      listener.deliveredMd5 = deliveredMd5;
      listener.deliveredKey = deliveredKey;
      queueMicrotask(() => {
        if (!this._closed) this._scheduleDelivery(entry);
      });
    };
    const onRejected = (err: unknown) => {
      clearBlocked();
      if (isStale()) return;
      listener.inProgress = false;
      if (
        content !== null &&
        entry.version === invokedVersion &&
        entry.deliveryKey === deliveredKey
      ) {
        listener.retryPayload = {
          version: invokedVersion,
          content,
          deliveredMd5,
          deliveredKey,
        };
      } else {
        listener.retryPayload = null;
      }
      this._reportError(err);
      this._armRetry(entry);
    };
    try {
      const result = listener.fn(content);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        (result as PromiseLike<unknown>).then(onFulfilled, onRejected);
      } else {
        onFulfilled();
      }
    } catch (err) {
      onRejected(err);
    }
  }

  private _armRetry(entry: ConfigEntry): void {
    if (this._closed || !this._isActive(entry) || entry.failoverReadPending) return;
    if (entry.retryTimer !== null) return;
    if (entry.nonRetryableVersion === entry.version && !this._hasPendingRetry(entry)) return;
    if (!this._hasCallableDueListener(entry)) return;
    const delay = entry.retryDelayMs;
    entry.retryTimer = this._timers.setTimeout(() => {
      entry.retryTimer = null;
      if (
        this._closed ||
        !this._isActive(entry) ||
        entry.failoverReadPending ||
        !this._hasCallableDueListener(entry)
      ) {
        return;
      }
      this._scheduleDelivery(entry);
    }, delay);
    entry.retryDelayMs = Math.min(delay * 2, CONFIG_RETRY_MAX_DELAY_MS);
  }

  private _ensureListen(entry: ConfigEntry): void {
    if (this._closed) return;
    void this._listenQueue
      .run(entry.key, async () => {
        if (
          !this._isActive(entry) ||
          entry.usingFailover ||
          entry.failoverRecoveryPending ||
          entry.failoverReadPending ||
          entry.record === null
        ) {
          return;
        }
        if (!this._transport.isConnected()) return;
        const desired = entry.record.md5;
        if (entry.listenMd5 === desired) return;
        const syncSeq = entry.syncSeq;
        const startEpoch = this._currentEpoch();
        try {
          const result = await this._proxy.batchListenWithEpoch(
            [{ dataId: entry.dataId, group: entry.group, tenant: entry.tenant, md5: desired }],
            true,
          );
          if (
            this._closed ||
            result.epoch !== this._currentEpoch() ||
            !this._isActive(entry) ||
            entry.usingFailover ||
            entry.failoverRecoveryPending ||
            entry.failoverReadPending ||
            entry.record?.md5 !== desired ||
            entry.syncSeq !== syncSeq
          ) {
            return;
          }
          entry.listenMd5 = desired;
          const isChanged = result.changed.some(
            (item) => item.dataId === entry.dataId && item.group === entry.group,
          );
          if (isChanged) {
            entry.consistentWithServer = false;
            this._startQuery(entry);
          } else {
            entry.consistentWithServer = true;
          }
        } catch (err) {
          if (
            this._closed ||
            this._currentEpoch() !== startEpoch ||
            !this._isActive(entry) ||
            entry.usingFailover ||
            entry.failoverRecoveryPending ||
            entry.failoverReadPending ||
            entry.record?.md5 !== desired ||
            entry.syncSeq !== syncSeq
          ) {
            return;
          }
          entry.consistentWithServer = false;
          entry.listenMd5 = null;
          this._logger.warn(
            '[ConfigPipeline] batch listen failed for dataId=%s group=%s: %s',
            entry.dataId,
            entry.group,
            (err as Error).message,
          );
        }
      })
      .catch((err) =>
        this._logger.error('[ConfigPipeline] listen task failed: %s', (err as Error).message),
      );
  }

  private _startQuery(entry: ConfigEntry): void {
    void this._queryEntry(entry).catch((err) => {
      if (!this._closed) this._reportError(err);
    });
  }

  private async _queryEntry(entry: ConfigEntry): Promise<void> {
    if (
      this._closed ||
      !this._isActive(entry) ||
      entry.usingFailover ||
      entry.failoverReadPending
    ) {
      return;
    }
    const startEpoch = this._currentEpoch();
    entry.syncSeq += 1;
    const seq = ++entry.querySeq;
    entry.consistentWithServer = false;
    let result: { record: ServerConfigRecord | null; epoch: number };
    try {
      result = await this._proxy.queryWithEpoch(entry.dataId, entry.group, entry.tenant);
    } catch (err) {
      if (this._closed) return;
      if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
      entry.syncSeq += 1;
      await this._queue.run(entry.key, async () => {
        if (!this._isCurrentQuery(entry, seq, startEpoch)) return;
        entry.consistentWithServer = false;
        this._reportError(err);
      });
      return;
    }
    if (!this._isCurrentQuery(entry, seq, result.epoch)) return;
    const committed = await this._applyServerRecord(entry, result.record, true, seq, result.epoch);
    if (committed) {
      this._scheduleDelivery(entry);
      this._ensureListen(entry);
    }
  }

  private _handleChangedConfigs(changed: ChangedConfig[]): void {
    for (const item of changed) {
      const entry = this._entries.get(this._entryKey(item.dataId, item.group));
      if (!entry || !this._isActive(entry) || entry.usingFailover || entry.failoverReadPending) {
        continue;
      }
      this._startQuery(entry);
    }
  }

  private _onDisconnected(): void {
    for (const entry of this._entries.values()) {
      entry.consistentWithServer = false;
      entry.listenMd5 = null;
      entry.syncSeq += 1;
    }
  }

  private async _onConnected(): Promise<void> {
    if (this._closed) return;
    const epoch = this._currentEpoch();
    for (const entry of Array.from(this._entries.values())) {
      if (this._closed || this._currentEpoch() !== epoch) return;
      if (!this._isActive(entry) || !entry.failoverReadPending) continue;
      await this._checkFailoverEntry(entry);
    }
    if (this._closed || this._currentEpoch() !== epoch) return;
    const queryEntries: ConfigEntry[] = [];
    const listenEntries: ConfigEntry[] = [];
    for (const entry of this._entries.values()) {
      if (!this._isActive(entry) || entry.usingFailover || entry.failoverReadPending) continue;
      if (entry.record === null || entry.failoverRecoveryPending) {
        queryEntries.push(entry);
      } else {
        listenEntries.push(entry);
      }
    }
    if (listenEntries.length > 0) {
      await this._sendBatchListen(listenEntries);
    }
    // A disconnect, reconnect or close during the listen must not start stale queries.
    if (this._closed || this._currentEpoch() !== epoch) return;
    for (const entry of queryEntries) {
      this._startQuery(entry);
    }
  }

  private _onConfigPush(evt: {
    dataId: string;
    group: string;
    tenant?: string;
    epoch?: number;
  }): void {
    if (this._closed) return;
    if (evt.epoch !== undefined && evt.epoch !== this._currentEpoch()) return;
    const entry = this._entries.get(this._entryKey(evt.dataId, evt.group));
    if (!entry || !this._isActive(entry)) return;
    // Pushes are ignored while failover is active or its read is unresolved (§6).
    if (entry.usingFailover || entry.failoverReadPending) return;
    const pushedTenant = normalizeTenant(evt.tenant);
    if (pushedTenant !== normalizeTenant(entry.tenant)) return;
    entry.consistentWithServer = false;
    this._startQuery(entry);
  }

  private async _sendBatchListen(entries: ConfigEntry[]): Promise<void> {
    const candidates: Array<{ entry: ConfigEntry; md5: string }> = [];
    for (const entry of entries) {
      if (
        !this._isActive(entry) ||
        entry.usingFailover ||
        entry.failoverRecoveryPending ||
        entry.failoverReadPending ||
        entry.record === null
      ) {
        continue;
      }
      candidates.push({ entry, md5: entry.record.md5 });
    }
    if (candidates.length === 0) return;
    await this._listenQueue.runMany(
      candidates.map(({ entry }) => entry.key),
      async () => {
        if (this._closed || !this._transport.isConnected()) return;
        const items = candidates
          .filter(
            ({ entry, md5 }) =>
              this._isActive(entry) &&
              !entry.usingFailover &&
              !entry.failoverRecoveryPending &&
              !entry.failoverReadPending &&
              entry.record?.md5 === md5,
          )
          .map(({ entry, md5 }) => ({ entry, md5, syncSeq: entry.syncSeq }));
        if (items.length === 0) return;
        const startEpoch = this._currentEpoch();
        let changed: ChangedConfig[];
        try {
          const result = await this._proxy.batchListenWithEpoch(
            items.map(({ entry, md5 }) => ({
              dataId: entry.dataId,
              group: entry.group,
              tenant: entry.tenant,
              md5,
            })),
            true,
          );
          if (this._closed || result.epoch !== this._currentEpoch()) return;
          changed = result.changed;
        } catch (err) {
          if (this._closed || this._currentEpoch() !== startEpoch) return;
          this._logger.warn('[ConfigPipeline] batch listen failed: %s', (err as Error).message);
          // Leave entries not consistent so the periodic check retries (Config Pipeline Spec §6).
          for (const { entry, md5, syncSeq } of items) {
            if (
              !this._isActive(entry) ||
              entry.usingFailover ||
              entry.failoverRecoveryPending ||
              entry.failoverReadPending ||
              entry.record?.md5 !== md5 ||
              entry.syncSeq !== syncSeq
            ) {
              continue;
            }
            entry.consistentWithServer = false;
            entry.listenMd5 = null;
          }
          return;
        }
        const changedKeys = new Set(changed.map((c) => this._entryKey(c.dataId, c.group)));
        const staleKeys = new Set<string>();
        for (const { entry, md5, syncSeq } of items) {
          if (
            !this._isActive(entry) ||
            entry.usingFailover ||
            entry.failoverRecoveryPending ||
            entry.failoverReadPending ||
            entry.record?.md5 !== md5 ||
            entry.syncSeq !== syncSeq
          ) {
            staleKeys.add(entry.key);
            continue;
          }
          if (changedKeys.has(entry.key)) continue; // Queried through _handleChangedConfigs.
          entry.listenMd5 = md5;
          entry.consistentWithServer = true;
        }
        this._handleChangedConfigs(
          changed.filter((item) => !staleKeys.has(this._entryKey(item.dataId, item.group))),
        );
      },
    );
  }

  private async periodicCheck(): Promise<void> {
    if (this._closed) return;
    const epoch = this._currentEpoch();
    const queried = await this._checkFailoverFiles();
    if (this._closed || this._currentEpoch() !== epoch) return;
    if (!this._transport.isConnected()) return;
    const listenEntries: ConfigEntry[] = [];
    const directQueries: ConfigEntry[] = [];
    for (const entry of this._entries.values()) {
      if (
        !this._isActive(entry) ||
        entry.usingFailover ||
        entry.failoverReadPending ||
        queried.has(entry)
      ) {
        continue;
      }
      if (entry.record === null || entry.failoverRecoveryPending) {
        directQueries.push(entry);
      } else if (!entry.consistentWithServer || entry.listenMd5 !== entry.record.md5) {
        listenEntries.push(entry);
      }
    }
    if (listenEntries.length > 0) {
      await this._sendBatchListen(listenEntries);
    }
    if (this._closed || this._currentEpoch() !== epoch) return;
    for (const entry of directQueries) {
      this._startQuery(entry);
    }
  }

  private async fullSync(): Promise<void> {
    if (this._closed || !this._transport.isConnected()) return;
    const epoch = this._currentEpoch();
    const listenEntries: ConfigEntry[] = [];
    const directQueries: ConfigEntry[] = [];
    for (const entry of this._entries.values()) {
      if (!this._isActive(entry) || entry.usingFailover || entry.failoverReadPending) continue;
      if (entry.record === null || entry.failoverRecoveryPending) {
        directQueries.push(entry);
      } else {
        listenEntries.push(entry);
      }
    }
    if (listenEntries.length > 0) {
      await this._sendBatchListen(listenEntries);
    }
    if (this._closed || this._currentEpoch() !== epoch) return;
    for (const entry of directQueries) {
      this._startQuery(entry);
    }
  }

  private async _checkFailoverFiles(): Promise<Set<ConfigEntry>> {
    const queried = new Set<ConfigEntry>();
    for (const entry of Array.from(this._entries.values())) {
      if (this._closed) break;
      if (!this._isActive(entry)) continue;
      const { cleared } = await this._checkFailoverEntry(entry);
      if (cleared) {
        queried.add(entry);
        this._startQuery(entry);
      }
    }
    return queried;
  }

  private async _checkFailoverEntry(
    entry: ConfigEntry,
  ): Promise<{ committed: boolean; cleared: boolean }> {
    let committed = false;
    let cleared = false;
    let resumed = false;
    try {
      await withSnapshotLock(this._snapshot, entry.snapshotKey, async () => {
        if (!this._isActive(entry)) return;
        const record = await this._snapshot.getFailoverRecord(entry.snapshotKey);
        if (!this._isActive(entry)) return;
        if (record !== null) {
          if (
            entry.usingFailover &&
            entry.failoverChangeToken === record.changeToken &&
            !entry.failoverReadPending
          ) {
            return;
          }
          await this._queue.run(entry.key, async () => {
            if (!this._isActive(entry)) return;
            if (
              entry.usingFailover &&
              entry.failoverChangeToken === record.changeToken &&
              !entry.failoverReadPending
            ) {
              return;
            }
            // Re-read inside the serialized critical section so overlapping checks
            // cannot commit the same failover transition twice or commit a stale token.
            const current = await this._snapshot.getFailoverRecord(entry.snapshotKey);
            if (current === null) return;
            if (entry.usingFailover && entry.failoverChangeToken === current.changeToken) {
              entry.failoverReadPending = false;
              resumed = true;
              return;
            }
            entry.usingFailover = true;
            entry.failoverMtime = current.mtime;
            entry.failoverChangeToken = current.changeToken;
            entry.failoverReadPending = false;
            this._commitRecord(entry, this._failoverRecord(current), false);
            committed = true;
          });
        } else if (entry.usingFailover) {
          await this._queue.run(entry.key, async () => {
            if (!this._isActive(entry) || !entry.usingFailover) return;
            const current = await this._snapshot.getFailoverRecord(entry.snapshotKey);
            if (current !== null) return;
            entry.usingFailover = false;
            entry.failoverReadPending = false;
            entry.failoverRecoveryPending = true;
            entry.failoverMtime = null;
            entry.failoverChangeToken = null;
            entry.consistentWithServer = false;
            entry.listenMd5 = null;
            cleared = true;
          });
        } else if (entry.failoverReadPending) {
          await this._queue.run(entry.key, async () => {
            if (!this._isActive(entry)) return;
            entry.failoverReadPending = false;
            resumed = true;
          });
        }
      });
    } catch (err) {
      await this._markFailoverReadPending(entry, err);
    }
    if (committed || resumed) this._scheduleDelivery(entry);
    return { committed, cleared };
  }

  private async _markFailoverReadPending(entry: ConfigEntry, err: unknown): Promise<void> {
    if (this._closed) return;
    await this._queue.run(entry.key, async () => {
      if (!this._isActive(entry)) return;
      if (!entry.failoverReadPending) {
        entry.failoverReadPending = true;
        if (entry.retryTimer) {
          this._timers.clearTimeout(entry.retryTimer);
          entry.retryTimer = null;
        }
        if (entry.attempt) {
          entry.attempt.controller.abort();
          entry.attempt = null;
          entry.attemptToken += 1;
        }
        entry.consistentWithServer = false;
        entry.listenMd5 = null;
        entry.querySeq += 1;
        entry.syncSeq += 1;
      }
      this._reportError(err);
    });
  }

  private _ensureTimersOnEntryAdded(): void {
    if (this._closed) return;
    if (!this._periodicTimer) this._schedulePeriodic();
    if (!this._fullSyncTimer) this._scheduleFullSync();
  }

  private _schedulePeriodic(): void {
    this._periodicTimer = this._timers.setTimeout(() => {
      this._periodicTimer = null;
      void this.periodicCheck()
        .catch((err) => this._reportError(err))
        .finally(() => {
          if (!this._closed && this._entries.size > 0 && !this._periodicTimer) {
            this._schedulePeriodic();
          }
        });
    }, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
  }

  private _scheduleFullSync(): void {
    this._fullSyncTimer = this._timers.setTimeout(() => {
      this._fullSyncTimer = null;
      void this.fullSync()
        .catch((err) => this._reportError(err))
        .finally(() => {
          if (!this._closed && this._entries.size > 0 && !this._fullSyncTimer) {
            this._scheduleFullSync();
          }
        });
    }, CONFIG_FULL_SYNC_INTERVAL_MS);
  }

  private _stopSyncTimers(): void {
    if (this._periodicTimer) {
      this._timers.clearTimeout(this._periodicTimer);
      this._periodicTimer = null;
    }
    if (this._fullSyncTimer) {
      this._timers.clearTimeout(this._fullSyncTimer);
      this._fullSyncTimer = null;
    }
  }

  private _emitLocalRead(dataId: string, group: string, source: 'failover' | 'snapshot'): void {
    this._onLocalRead({ dataId, group, namespace: this._namespace, source });
  }

  private async _transformResponse(input: {
    dataId: string;
    group: string;
    source: 'server' | 'snapshot' | 'failover';
    content: string;
    encryptedDataKey?: string;
  }): Promise<string> {
    this._assertOpen();
    const controller = new AbortController();
    this._activeControllers.add(controller);
    try {
      const result = await this._filters.runOnResponse(
        { ...input, namespace: this._namespace },
        controller.signal,
      );
      this._assertOpen();
      return result.content;
    } catch (err) {
      if (this._closed) throw this._closedError();
      throw err;
    } finally {
      this._activeControllers.delete(controller);
    }
  }

  private async _publish(
    dataId: string,
    group: string,
    content: string,
    type: string | undefined,
    casMd5: string | undefined,
  ): Promise<boolean> {
    this._assertOpen();
    const controller = new AbortController();
    this._activeControllers.add(controller);
    let transformed: { content: string; encryptedDataKey?: string };
    try {
      transformed = await this._filters.runOnPublish(
        { dataId, group, namespace: this._namespace, content },
        controller.signal,
      );
      this._assertOpen();
    } catch (err) {
      if (this._closed) throw this._closedError();
      throw err;
    } finally {
      this._activeControllers.delete(controller);
    }
    this._assertOpen();
    try {
      const result = await this._proxy.publishSingle(
        dataId,
        group,
        this._namespace,
        {
          content: transformed.content,
          encryptedDataKey: transformed.encryptedDataKey,
          type,
        },
        casMd5,
      );
      this._assertOpen();
      return result;
    } catch (err) {
      if (this._closed) throw this._closedError();
      throw err;
    }
  }

  /** Caller must hold the snapshot lock for `key`. */
  private async _saveSnapshot(
    key: string,
    content: string,
    encryptedDataKey?: string,
  ): Promise<void> {
    try {
      await this._snapshot.saveSnapshotRecord(key, { content, encryptedDataKey });
    } catch (err) {
      // Snapshot failure must not fail the read (Config Pipeline Spec §5).
      this._reportError(err);
    }
  }

  /** Caller must hold the snapshot lock for `key`. */
  private async _restoreSnapshot(
    key: string,
    previous: { content: string; encryptedDataKey?: string } | null,
  ): Promise<void> {
    if (previous === null) {
      await this._deleteSnapshot(key);
      return;
    }
    await this._saveSnapshot(key, previous.content, previous.encryptedDataKey);
  }

  /** Caller must hold the snapshot lock for `key`. */
  private async _deleteSnapshot(key: string): Promise<void> {
    try {
      await this._snapshot.delete(key);
    } catch (err) {
      this._reportError(err);
    }
  }
}
