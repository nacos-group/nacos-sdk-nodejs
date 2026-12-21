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

const ENVELOPE_MARKER = '__nacos_snapshot_v1__';

/** Snapshot content persisted to disk, optionally paired with the encrypted data key. */
export interface SnapshotContent {
  content: string;
  encryptedDataKey?: string;
}

/**
 * Encode snapshot content for persistence. Plain content stays raw; content
 * carrying an encrypted data key is wrapped in a JSON envelope so the key
 * round-trips with it (CFG-60).
 */
export function encodeSnapshotRecord(record: SnapshotContent): string {
  if (!record.encryptedDataKey) {
    return record.content;
  }
  return JSON.stringify({
    [ENVELOPE_MARKER]: 1,
    content: record.content,
    encryptedDataKey: record.encryptedDataKey,
  });
}

/**
 * Decode a persisted snapshot record. Raw text, including empty strings and
 * JSON-looking content that is not an envelope, is returned as plain content
 * (MIG-04).
 */
export function decodeSnapshotRecord(raw: string): SnapshotContent {
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const keys = Object.keys(parsed);
      if (
        keys.length === 3 &&
        parsed[ENVELOPE_MARKER] === 1 &&
        typeof parsed.content === 'string' &&
        typeof parsed.encryptedDataKey === 'string'
      ) {
        return { content: parsed.content, encryptedDataKey: parsed.encryptedDataKey };
      }
    } catch (_) {
      // plain content that starts with '{' is not an envelope
    }
  }
  return { content: raw };
}
