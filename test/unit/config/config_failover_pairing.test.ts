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
import * as assert from 'assert';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mm from 'mm';
import {
  CipherDataKeyMissingError,
  ConfigEncryptionError,
  ConfigEncryptionFilter,
} from '../../../packages/client/src/config';
import type { ConfigFilter } from '../../../packages/client/src/config/config_filter';
import { ConfigPipeline } from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { createDefaultConfiguration } from '../../support/config';
import { ControlledConfigTransport } from '../../support/config_controlled_transport';
import { FakeClock, flush } from '../../support/fake_clock';
import {
  failoverPaths,
  writeFailoverContent,
  writeFailoverDataKey,
  writeFailoverGeneration,
  writeFailoverPair,
} from '../../support/failover_files';
import { aesEcbEncryptBase64, KmsStub } from '../../support/kms_stub';

const noop = { info() {}, warn() {}, error() {} };
const DATA_ID = 'cipher-kms-aes-128-failover-pair';
const GROUP = 'g';
const SNAPSHOT_KEY = `${GROUP}/${DATA_ID}`;
const UPDATE_ORDERS = ['content-first', 'key-first'] as const;
type UpdateOrder = (typeof UPDATE_ORDERS)[number];

const mzFs: any = require('mz/fs');

interface PipelineEnv {
  cacheDir: string;
  pipeline: ConfigPipeline;
  snapshot: Snapshot;
  transport: ControlledConfigTransport;
  clock: FakeClock;
  errors: unknown[];
}

let tempDirs: string[] = [];

async function makePipeline(): Promise<PipelineEnv> {
  const cacheDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'nacos-failover-pair-'));
  tempDirs.push(cacheDir);
  const snapshot = new Snapshot({
    configuration: createDefaultConfiguration({ cacheDir }),
  });
  await snapshot.ready();
  const transport = new ControlledConfigTransport();
  transport.autoRespond = (_message, type) => {
    if (type === 'ConfigBatchListenRequest') {
      return { resultCode: 200, changedConfigs: [] };
    }
    throw new Error(`unexpected request in failover test: ${type}`);
  };
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const namespace = 'public';
  const proxy = new GrpcConfigProxy({ transportClient: transport, namespace, logger: noop });
  const pipeline = new ConfigPipeline({
    transport,
    proxy,
    snapshot,
    namespace,
    snapshotKey: (dataId, group) => `${group}/${dataId}`,
    onError: (error) => errors.push(error),
    onLocalRead: () => {},
    logger: noop,
    timers: clock,
  });
  return { cacheDir, pipeline, snapshot, transport, clock, errors };
}

async function periodicCheck(pipeline: ConfigPipeline): Promise<void> {
  await (
    pipeline as unknown as {
      periodicCheck(): Promise<void>;
    }
  ).periodicCheck();
}

function recordingEncryptionFilter(kms: KmsStub): {
  filter: ConfigFilter;
  seen: Array<{ content: string; encryptedDataKey?: string }>;
} {
  const inner = new ConfigEncryptionFilter({ kmsClient: kms });
  const seen: Array<{ content: string; encryptedDataKey?: string }> = [];
  const filter: ConfigFilter = {
    name: 'recording-config-encryption',
    order: 0,
    onResponse: async (context) => {
      const entry: { content: string; encryptedDataKey?: string } = { content: context.content };
      if (context.encryptedDataKey !== undefined) {
        entry.encryptedDataKey = context.encryptedDataKey;
      }
      seen.push(entry);
      await inner.onResponse!(context);
    },
    onPublish: async (context) => {
      await inner.onPublish!(context);
    },
    close: () => inner.close(),
  };
  return { filter, seen };
}

async function waitFor(condition: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${message}`);
}

async function makeEncryptedPair(
  kms: KmsStub,
  plaintext: string,
): Promise<{ content: string; encryptedDataKey: string }> {
  const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
  return {
    content: aesEcbEncryptBase64(plaintext, dataKey.plaintext, 'aes-128-ecb'),
    encryptedDataKey: dataKey.ciphertextBlob,
  };
}

async function coordinatedUpdate(
  cacheDir: string,
  key: string,
  order: UpdateOrder,
  pair: { content: string; encryptedDataKey: string },
  options: { contentMtime?: number; keyMtime?: number; manifest?: boolean } = {},
): Promise<void> {
  if (order === 'content-first') {
    await writeFailoverContent(cacheDir, key, pair.content, options.contentMtime);
    await writeFailoverDataKey(cacheDir, key, pair.encryptedDataKey, options.keyMtime);
  } else {
    await writeFailoverDataKey(cacheDir, key, pair.encryptedDataKey, options.keyMtime);
    await writeFailoverContent(cacheDir, key, pair.content, options.contentMtime);
  }
  if (options.manifest !== false) {
    await writeFailoverGeneration(cacheDir, key, pair.content, pair.encryptedDataKey);
  }
}

function installUpdateAfterContentRead(
  paths: { content: string; dataKey: string },
  run: () => Promise<void>,
): void {
  const originalRead = mzFs.readFile;
  let triggered = false;
  mm(mzFs, 'readFile', async (filepath: string, ...args: unknown[]) => {
    const result = await originalRead.apply(mzFs, [filepath, ...args]);
    if (filepath === paths.content && !triggered) {
      triggered = true;
      await run();
    }
    return result;
  });
}

describe('ConfigPipeline failover record safety', () => {
  afterEach(async () => {
    mm.restore();
    for (const dir of tempDirs) {
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it('ENC-08: cancels a stale failover retry when B replaces the files with unchanged timestamps', async () => {
    const env = await makePipeline();
    const kms = new KmsStub();
    const a = await makeEncryptedPair(kms, 'failover-a');
    const b = await makeEncryptedPair(kms, 'failover-b');
    await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, a.content, a.encryptedDataKey, {
      contentMtime: 1000,
      keyMtime: 2000,
    });
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    kms.decryptFailuresByCiphertext.set(a.encryptedDataKey, 100);

    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, GROUP, (content) => {
      received.push(content);
    });
    await waitFor(() => env.errors.length === 1, 'initial failover decrypt failure');

    assert.deepStrictEqual(received, []);
    assert(env.errors[0] instanceof ConfigEncryptionError);
    assert.strictEqual((env.errors[0] as ConfigEncryptionError).retryable, true);

    await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, b.content, b.encryptedDataKey, {
      contentMtime: 1000,
      keyMtime: 2000,
    });
    await periodicCheck(env.pipeline);
    await waitFor(() => received.length === 1, 'replacement failover value');
    assert.deepStrictEqual(received, ['failover-b']);
    assert.strictEqual(await env.pipeline.getConfig(DATA_ID, GROUP), 'failover-b');

    kms.decryptFailuresByCiphertext.delete(a.encryptedDataKey);
    await env.clock.advance(130000);
    await flush();

    assert.deepStrictEqual(received, ['failover-b'], 'late or retried A must never be delivered');
    assert.strictEqual(
      kms.decryptCalls.filter((call) => call === a.encryptedDataKey).length,
      1,
      'the stale A attempt was not retried after B committed',
    );
  });

  it('ENC-08: preserves the delivered value during a key read EIO and retries the read', async () => {
    const env = await makePipeline();
    const kms = new KmsStub();
    const a = await makeEncryptedPair(kms, 'failover-a');
    const b = await makeEncryptedPair(kms, 'failover-b');
    await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, a.content, a.encryptedDataKey, {
      contentMtime: 1000,
      keyMtime: 2000,
    });
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, GROUP, (content) => {
      received.push(content);
    });
    await waitFor(() => received.length === 1, 'initial failover delivery');
    assert.deepStrictEqual(received, ['failover-a']);

    const paths = failoverPaths(env.cacheDir, SNAPSHOT_KEY);
    await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, b.content, b.encryptedDataKey, {
      contentMtime: 1000,
      keyMtime: 2000,
    });
    const originalRead = mzFs.readFile;
    let failKeyRead = true;
    mm(mzFs, 'readFile', (filepath: string, ...args: unknown[]) => {
      if (filepath === paths.dataKey && failKeyRead) {
        const error: NodeJS.ErrnoException = new Error('EIO: transient key read failure');
        error.code = 'EIO';
        return Promise.reject(error);
      }
      return originalRead.apply(mzFs, [filepath, ...args]);
    });

    await periodicCheck(env.pipeline);
    assert.deepStrictEqual(received, ['failover-a'], 'an I/O failure preserves the last value');
    assert.strictEqual(env.errors.length, 1);
    assert(env.errors[0] instanceof Error && env.errors[0].name === 'FailoverReadError');

    failKeyRead = false;
    mm.restore();
    await periodicCheck(env.pipeline);
    await waitFor(() => received.length === 2, 'recovered failover delivery');
    assert.deepStrictEqual(received, ['failover-a', 'failover-b']);
    assert.strictEqual(env.errors.length, 1);
  });

  it('ENC-08: delivers once after a key-only correction with unchanged timestamps', async () => {
    const env = await makePipeline();
    const kms = new KmsStub();
    const a = await makeEncryptedPair(kms, 'failover-a');
    await writeFailoverContent(env.cacheDir, SNAPSHOT_KEY, a.content, 1000);
    await writeFailoverDataKey(env.cacheDir, SNAPSHOT_KEY, ' \n ', 2000);
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));

    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, GROUP, (content) => {
      received.push(content);
    });
    await waitFor(() => env.errors.length === 1, 'missing key failure');
    assert.deepStrictEqual(received, []);
    assert(env.errors[0] instanceof CipherDataKeyMissingError);
    assert.strictEqual((env.errors[0] as CipherDataKeyMissingError).retryable, false);

    const paths = failoverPaths(env.cacheDir, SNAPSHOT_KEY);
    const contentBefore = await fsPromises.stat(paths.content);
    await writeFailoverDataKey(env.cacheDir, SNAPSHOT_KEY, a.encryptedDataKey, 2000);
    await periodicCheck(env.pipeline);
    await waitFor(() => received.length === 1, 'corrected key delivery');
    const contentAfter = await fsPromises.stat(paths.content);

    assert.deepStrictEqual(received, ['failover-a']);
    assert.strictEqual(contentAfter.mtimeMs, contentBefore.mtimeMs);
    await periodicCheck(env.pipeline);
    await flush();
    assert.deepStrictEqual(received, ['failover-a']);
  });

  for (const order of UPDATE_ORDERS) {
    it(`ENC-08: getConfig receives only the complete pair during a coordinated ${order} update`, async () => {
      const env = await makePipeline();
      const kms = new KmsStub();
      const a = await makeEncryptedPair(kms, 'failover-a');
      const b = await makeEncryptedPair(kms, 'failover-b');
      await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, a.content, a.encryptedDataKey, {
        contentMtime: 1000,
        keyMtime: 2000,
        manifest: true,
      });
      const { filter, seen } = recordingEncryptionFilter(kms);
      env.pipeline.addConfigFilter(filter);
      installUpdateAfterContentRead(failoverPaths(env.cacheDir, SNAPSHOT_KEY), () =>
        coordinatedUpdate(env.cacheDir, SNAPSHOT_KEY, order, b, {
          contentMtime: 1000,
          keyMtime: 2000,
        }),
      );

      assert.strictEqual(await env.pipeline.getConfig(DATA_ID, GROUP), 'failover-b');
      assert.deepStrictEqual(seen, [{ content: b.content, encryptedDataKey: b.encryptedDataKey }]);
      assert.deepStrictEqual(env.errors, []);
    });

    it(`ENC-08: initial subscription receives only the complete pair during a coordinated ${order} update`, async () => {
      const env = await makePipeline();
      const kms = new KmsStub();
      const a = await makeEncryptedPair(kms, 'failover-a');
      const b = await makeEncryptedPair(kms, 'failover-b');
      await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, a.content, a.encryptedDataKey, {
        contentMtime: 1000,
        keyMtime: 2000,
        manifest: true,
      });
      const { filter, seen } = recordingEncryptionFilter(kms);
      env.pipeline.addConfigFilter(filter);
      installUpdateAfterContentRead(failoverPaths(env.cacheDir, SNAPSHOT_KEY), () =>
        coordinatedUpdate(env.cacheDir, SNAPSHOT_KEY, order, b, {
          contentMtime: 1000,
          keyMtime: 2000,
        }),
      );

      const received: Array<string | null> = [];
      env.pipeline.subscribe(DATA_ID, GROUP, (content) => {
        received.push(content);
      });
      await waitFor(() => received.length === 1, 'initial subscription delivery');

      assert.deepStrictEqual(received, ['failover-b']);
      assert.deepStrictEqual(seen, [{ content: b.content, encryptedDataKey: b.encryptedDataKey }]);
      assert.deepStrictEqual(env.errors, []);
    });

    it(`ENC-08: periodic refresh receives only the complete pair during a coordinated ${order} update`, async () => {
      const env = await makePipeline();
      const kms = new KmsStub();
      const a = await makeEncryptedPair(kms, 'failover-a');
      const b = await makeEncryptedPair(kms, 'failover-b');
      await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, a.content, a.encryptedDataKey, {
        contentMtime: 1000,
        keyMtime: 2000,
        manifest: true,
      });
      const { filter, seen } = recordingEncryptionFilter(kms);
      env.pipeline.addConfigFilter(filter);
      const received: Array<string | null> = [];
      env.pipeline.subscribe(DATA_ID, GROUP, (content) => {
        received.push(content);
      });
      await waitFor(() => received.length === 1, 'initial failover delivery');
      assert.deepStrictEqual(received, ['failover-a']);

      installUpdateAfterContentRead(failoverPaths(env.cacheDir, SNAPSHOT_KEY), () =>
        coordinatedUpdate(env.cacheDir, SNAPSHOT_KEY, order, b, {
          contentMtime: 1000,
          keyMtime: 2000,
        }),
      );
      await periodicCheck(env.pipeline);
      await waitFor(() => received.length === 2, 'refresh failover delivery');
      await periodicCheck(env.pipeline);
      await flush();

      assert.deepStrictEqual(received, ['failover-a', 'failover-b']);
      assert.deepStrictEqual(seen, [
        { content: a.content, encryptedDataKey: a.encryptedDataKey },
        { content: b.content, encryptedDataKey: b.encryptedDataKey },
      ]);
      assert.deepStrictEqual(env.errors, []);
    });

    it(`ENC-08: never filters a paused mixed pair during a coordinated ${order} update`, async () => {
      const env = await makePipeline();
      const kms = new KmsStub();
      const a = await makeEncryptedPair(kms, 'failover-a');
      const b = await makeEncryptedPair(kms, 'failover-b');
      await writeFailoverPair(env.cacheDir, SNAPSHOT_KEY, a.content, a.encryptedDataKey, {
        contentMtime: 1000,
        keyMtime: 2000,
        manifest: true,
      });
      const { filter, seen } = recordingEncryptionFilter(kms);
      env.pipeline.addConfigFilter(filter);
      const received: Array<string | null> = [];
      env.pipeline.subscribe(DATA_ID, GROUP, (content) => {
        received.push(content);
      });
      await waitFor(() => received.length === 1, 'initial failover delivery');

      if (order === 'content-first') {
        await writeFailoverContent(env.cacheDir, SNAPSHOT_KEY, b.content, 1000);
      } else {
        await writeFailoverDataKey(env.cacheDir, SNAPSHOT_KEY, b.encryptedDataKey, 2000);
      }
      await periodicCheck(env.pipeline);
      await flush();

      assert.deepStrictEqual(received, ['failover-a']);
      assert.deepStrictEqual(seen, [{ content: a.content, encryptedDataKey: a.encryptedDataKey }]);
      assert.strictEqual(env.errors.length, 1);
      assert(env.errors[0] instanceof Error && env.errors[0].name === 'FailoverReadError');

      if (order === 'content-first') {
        await writeFailoverDataKey(env.cacheDir, SNAPSHOT_KEY, b.encryptedDataKey, 2000);
      } else {
        await writeFailoverContent(env.cacheDir, SNAPSHOT_KEY, b.content, 1000);
      }
      await writeFailoverGeneration(env.cacheDir, SNAPSHOT_KEY, b.content, b.encryptedDataKey);
      await periodicCheck(env.pipeline);
      await waitFor(() => received.length === 2, 'completed update delivery');
      await periodicCheck(env.pipeline);
      await flush();

      assert.deepStrictEqual(received, ['failover-a', 'failover-b']);
      assert.deepStrictEqual(seen, [
        { content: a.content, encryptedDataKey: a.encryptedDataKey },
        { content: b.content, encryptedDataKey: b.encryptedDataKey },
      ]);
      assert.strictEqual(env.errors.length, 1);
    });
  }
});
