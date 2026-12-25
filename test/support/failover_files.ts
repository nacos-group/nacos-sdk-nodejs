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
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const FAILOVER_GENERATION_MARKER = '__nacos_failover_generation_v1__';

export function failoverHash(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function encodeFailoverGeneration(content: string, encryptedDataKey?: string): string {
  const trimmedKey = encryptedDataKey?.trim();
  return JSON.stringify({
    [FAILOVER_GENERATION_MARKER]: 1,
    contentHash: failoverHash(content),
    encryptedDataKeyHash: trimmedKey ? failoverHash(trimmedKey) : null,
  });
}

export function failoverPaths(cacheDir: string, key: string) {
  return {
    content: path.join(cacheDir, 'failover', key),
    dataKey: path.join(cacheDir, 'encrypted-data-key', 'failover', key),
    generation: path.join(cacheDir, 'failover-generation', key),
  };
}

async function setMtime(filePath: string, mtime?: number): Promise<void> {
  if (mtime !== undefined) {
    await fs.utimes(filePath, new Date(mtime), new Date(mtime));
  }
}

export async function writeFailoverContent(
  cacheDir: string,
  key: string,
  content: string,
  mtime?: number,
): Promise<void> {
  const paths = failoverPaths(cacheDir, key);
  await fs.mkdir(path.dirname(paths.content), { recursive: true });
  await fs.writeFile(paths.content, content, 'utf8');
  await setMtime(paths.content, mtime);
}

export async function writeFailoverDataKey(
  cacheDir: string,
  key: string,
  encryptedDataKey: string | null,
  mtime?: number,
): Promise<void> {
  const paths = failoverPaths(cacheDir, key);
  if (encryptedDataKey === null) {
    await fs.rm(paths.dataKey, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(paths.dataKey), { recursive: true });
  await fs.writeFile(paths.dataKey, encryptedDataKey, 'utf8');
  await setMtime(paths.dataKey, mtime);
}

export async function writeFailoverGeneration(
  cacheDir: string,
  key: string,
  content: string,
  encryptedDataKey?: string | null,
): Promise<void> {
  const paths = failoverPaths(cacheDir, key);
  const normalizedKey = encryptedDataKey ?? undefined;
  await fs.mkdir(path.dirname(paths.generation), { recursive: true });
  const tmpPath = `${paths.generation}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, encodeFailoverGeneration(content, normalizedKey), 'utf8');
  await fs.rename(tmpPath, paths.generation);
}

export async function writeFailoverPair(
  cacheDir: string,
  key: string,
  content: string,
  encryptedDataKey?: string | null,
  options: {
    manifest?: boolean;
    contentMtime?: number;
    keyMtime?: number;
  } = {},
): Promise<void> {
  await writeFailoverContent(cacheDir, key, content, options.contentMtime);
  await writeFailoverDataKey(cacheDir, key, encryptedDataKey ?? null, options.keyMtime);
  if (options.manifest) {
    await writeFailoverGeneration(cacheDir, key, content, encryptedDataKey);
  }
}
