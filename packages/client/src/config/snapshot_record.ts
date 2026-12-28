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

import type { SnapshotRecord } from './interface';

const SIDECAR_MARKER = '__nacos_snapshot_sidecar_v1__';
const BROKEN_SIDECAR_MARKER = '__nacos_snapshot_sidecar_broken_v1__';

/**
 * Encode the paired sidecar record. The sidecar lives in its own directory, so
 * user content is never interpreted as metadata and JSON configs stay intact.
 */
export function encodeSnapshotRecord(record: SnapshotRecord): string {
  const payload: Record<string, unknown> = {
    [SIDECAR_MARKER]: 1,
    content: record.content,
  };
  if (record.encryptedDataKey) {
    payload.encryptedDataKey = record.encryptedDataKey;
  }
  return JSON.stringify(payload);
}

/**
 * A rollback that could not restore the previous pair writes this marker over
 * the sidecar. Readers must reject the incomplete pair instead of falling back
 * to a raw file as a legacy snapshot.
 */
export function encodeBrokenSnapshotPairMarker(): string {
  return JSON.stringify({ [BROKEN_SIDECAR_MARKER]: 1 });
}

export function isBrokenSnapshotPairMarker(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed[BROKEN_SIDECAR_MARKER] === 1
    );
  } catch (_) {
    return false;
  }
}

/** Decode a sidecar record; returns null for unrelated or malformed content. */
export function decodeSnapshotRecord(raw: string): SnapshotRecord | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (parsed[SIDECAR_MARKER] !== 1 || typeof parsed.content !== 'string') {
      return null;
    }
    if (parsed.encryptedDataKey === undefined) {
      return { content: parsed.content };
    }
    if (typeof parsed.encryptedDataKey !== 'string') {
      return null;
    }
    if (!parsed.encryptedDataKey) {
      return { content: parsed.content };
    }
    return { content: parsed.content, encryptedDataKey: parsed.encryptedDataKey };
  } catch (_) {
    return null;
  }
}
