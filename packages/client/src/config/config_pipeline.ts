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

import { NacosAuthError } from '../common/errors';
import { NamingTransportClient } from '../remote/rpc_transport_client';
import { ConfigFilter, ConfigFilterChain } from './config_filter';
import { withSnapshotLock } from './disaster_recovery';
import { GrpcConfigProxy, ServerConfigRecord } from './grpc_config_proxy';
import { ISnapshot } from './interface';
import { KeyedAsyncQueue } from './keyed_queue';
import { decodeSnapshotRecord, encodeSnapshotRecord } from './snapshot_record';
import { getMD5String } from './utils';

/** Interval of the periodic changed-config check (Config Pipeline Spec §10). */
export const CONFIG_PERIODIC_CHECK_INTERVAL_MS = 5000;
/** Interval of the full config sync (Config Pipeline Spec §10). */
export const CONFIG_FULL_SYNC_INTERVAL_MS = 180000;
/** Initial delay before retrying a failed notification (Config Pipeline Spec §8). */
export const CONFIG_RETRY_INITIAL_DELAY_MS = 1000;
/** Maximum delay between notification retries (Config Pipeline Spec §8). */
export const CONFIG_RETRY_MAX_DELAY_MS = 60000;
/** Threshold after which a listener is reported blocked (Config Pipeline Spec §8). */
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

/** Placeholder entry state; subscription tasks extend this with listener and sync fields. */
interface ConfigEntry {
  readonly key: string;
}

/** MD5 of a raw content value; a missing config maps to an empty string. */
export function rawContentMd5(content: string | null): string {
  return content === null ? '' : getMD5String(content);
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
  private readonly _activeControllers = new Set<AbortController>();
  private _closed = false;
  private _unsubscribeConnection: (() => void) | null = null;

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
  }

  /** Registers a response filter; ignored after the pipeline is closed. */
  addConfigFilter(filter: ConfigFilter): void {
    if (this._closed) return;
    this._filters.add(filter);
  }

  /** Fetches a config, falling back to failover and then the local snapshot. */
  async getConfig(dataId: string, group: string): Promise<string | null> {
    const key = this._snapshotKey(dataId, group);
    return await withSnapshotLock(this._snapshot, key, async () => {
      const failover = await this._snapshot.getFailover(key);
      if (failover !== null) {
        this._emitLocalRead(dataId, group, 'failover');
        return await this._transformResponse({
          dataId,
          group,
          source: 'failover',
          content: failover,
        });
      }

      let raw: ServerConfigRecord | null;
      try {
        raw = await this._proxy.query(dataId, group, this._namespace);
      } catch (err) {
        if (err instanceof NacosAuthError) {
          throw err;
        }
        const cached = await this._snapshot.get(key);
        if (cached === null) {
          throw err;
        }
        this._onError(err);
        const decoded = decodeSnapshotRecord(cached);
        this._emitLocalRead(dataId, group, 'snapshot');
        return await this._transformResponse({
          dataId,
          group,
          source: 'snapshot',
          content: decoded.content,
          encryptedDataKey: decoded.encryptedDataKey,
        });
      }

      if (raw === null) {
        await this._deleteSnapshot(key);
        return null;
      }

      await this._saveSnapshot(key, raw.content, raw.encryptedDataKey);
      return await this._transformResponse({
        dataId,
        group,
        source: 'server',
        content: raw.content,
        encryptedDataKey: raw.encryptedDataKey,
      });
    });
  }

  /** Removes a config and its snapshot when the server confirms removal. */
  async remove(dataId: string, group: string): Promise<boolean> {
    const key = this._snapshotKey(dataId, group);
    return await withSnapshotLock(this._snapshot, key, async () => {
      const removed = await this._proxy.remove(dataId, group, this._namespace);
      if (removed !== true) {
        return false;
      }
      await this._deleteSnapshot(key);
      return true;
    });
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

  /** Stops the pipeline and releases filters and in-flight transforms. */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    for (const controller of this._activeControllers) {
      controller.abort();
    }
    this._activeControllers.clear();
    this._filters.close(this._onError);
    this._entries.clear();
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
    const controller = new AbortController();
    this._activeControllers.add(controller);
    try {
      const result = await this._filters.runOnResponse(
        { ...input, namespace: this._namespace },
        controller.signal,
      );
      return result.content;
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
    const controller = new AbortController();
    this._activeControllers.add(controller);
    let transformed: { content: string; encryptedDataKey?: string };
    try {
      transformed = await this._filters.runOnPublish(
        { dataId, group, namespace: this._namespace, content },
        controller.signal,
      );
    } finally {
      this._activeControllers.delete(controller);
    }
    return await this._proxy.publishSingle(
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
  }

  private async _saveSnapshot(
    key: string,
    content: string,
    encryptedDataKey?: string,
  ): Promise<void> {
    try {
      await this._snapshot.save(key, encodeSnapshotRecord({ content, encryptedDataKey }));
    } catch (err) {
      // Snapshot failure must not fail the read (Config Pipeline Spec §5).
      this._onError(err);
    }
  }

  private async _deleteSnapshot(key: string): Promise<void> {
    try {
      await this._snapshot.delete(key);
    } catch (err) {
      this._onError(err);
    }
  }
}
