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
import { NacosValidationError } from '../common/errors';

/** Context passed to config filter hooks. */
export interface ConfigFilterContext {
  readonly dataId: string;
  readonly group: string;
  readonly namespace: string;
  /** Absent on publish. */
  readonly source?: 'server' | 'snapshot' | 'failover';
  /** Aborted when the result is no longer needed. */
  readonly signal: AbortSignal;
  content: string;
  encryptedDataKey?: string;
}

/** Transform hook applied to configuration content on publish and on response. */
export interface ConfigFilter {
  readonly name: string;
  readonly order: number;
  onPublish?(context: ConfigFilterContext): void | Promise<void>;
  onResponse?(context: ConfigFilterContext): void | Promise<void>;
  close?(): void | Promise<void>;
}

/** Input to the response filter chain; the chain works on a copy of this record. */
export interface FilterResponseInput {
  dataId: string;
  group: string;
  namespace: string;
  source: 'server' | 'snapshot' | 'failover';
  content: string;
  encryptedDataKey?: string;
}

/** Input to the publish filter chain. Publish has no content source. */
export interface FilterPublishInput {
  dataId: string;
  group: string;
  namespace: string;
  content: string;
}

/**
 * Returns true when a filter failed with `retryable: false`, which tells
 * delivery that retrying cannot help (Config Pipeline Spec §8).
 */
export function isNonRetryableFilterError(error: unknown): boolean {
  return (
    !!error && typeof error === 'object' && (error as { retryable?: unknown }).retryable === false
  );
}

/**
 * Runs registered config filters in ascending `order`, keeping insertion order
 * for ties. Duplicate filter names are ignored (Config Pipeline Spec §8).
 */
export class ConfigFilterChain {
  private readonly filters: Array<{ filter: ConfigFilter; seq: number }> = [];
  private readonly names = new Set<string>();
  private seq = 0;
  private closed = false;

  /** Registers a filter, or ignores it when a filter with the same name exists. */
  add(filter: ConfigFilter): void {
    if (!filter || typeof filter.name !== 'string' || filter.name.length === 0) {
      throw new NacosValidationError('[ConfigFilter] filter.name must be a non-empty string');
    }
    if (this.closed || this.names.has(filter.name)) {
      return;
    }
    if (typeof filter.order !== 'number' || !Number.isFinite(filter.order)) {
      throw new NacosValidationError(
        `[ConfigFilter] filter ${filter.name} order must be a finite number`,
      );
    }
    for (const hook of ['onPublish', 'onResponse', 'close'] as const) {
      if (filter[hook] !== undefined && typeof filter[hook] !== 'function') {
        throw new NacosValidationError(
          `[ConfigFilter] filter ${filter.name} ${hook} must be a function`,
        );
      }
    }
    this.names.add(filter.name);
    this.filters.push({ filter, seq: this.seq++ });
    this.filters.sort((a, b) => a.filter.order - b.filter.order || a.seq - b.seq);
  }

  /** Runs `onPublish` hooks on a copy of the publish input. */
  async runOnPublish(
    input: FilterPublishInput,
    signal: AbortSignal,
  ): Promise<{ content: string; encryptedDataKey?: string }> {
    const ctx: ConfigFilterContext = { ...input, signal };
    for (const { filter } of this.filters.slice()) {
      if (this.closed) break;
      if (filter.onPublish) {
        await filter.onPublish(ctx);
      }
    }
    return ctx.encryptedDataKey !== undefined
      ? { content: ctx.content, encryptedDataKey: ctx.encryptedDataKey }
      : { content: ctx.content };
  }

  /** Runs `onResponse` hooks on a copy of the response input. */
  async runOnResponse(
    input: FilterResponseInput,
    signal: AbortSignal,
  ): Promise<{ content: string }> {
    const ctx: ConfigFilterContext = { ...input, signal };
    for (const { filter } of this.filters.slice()) {
      if (this.closed) break;
      if (filter.onResponse) {
        await filter.onResponse(ctx);
      }
    }
    return { content: ctx.content };
  }

  /** Calls `close` on every filter once, clears the chain and routes failures to `onError`. */
  close(onError: (error: unknown) => void): void {
    if (this.closed) return;
    this.closed = true;
    const filters = this.filters.splice(0);
    this.names.clear();
    for (const { filter } of filters) {
      if (!filter.close) {
        continue;
      }
      try {
        const result = filter.close();
        if (result && typeof (result as Promise<void>).then === 'function') {
          (result as Promise<void>).catch((err) => onError(err));
        }
      } catch (err) {
        onError(err);
      }
    }
  }
}
