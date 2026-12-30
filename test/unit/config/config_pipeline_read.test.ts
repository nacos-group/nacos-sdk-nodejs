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
import * as path from 'path';
import { ConfigFilter } from '../../../packages/client/src/config/config_filter';
import {
  ConfigPipeline,
  LocalReadInfo,
  rawContentMd5,
} from '../../../packages/client/src/config/config_pipeline';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';
import { ControlledConfigTransport } from '../../support/config_controlled_transport';
import { createDefaultConfiguration } from '../../support/config';
import { FakeClock, flush } from '../../support/fake_clock';
import { MemorySnapshot } from '../../support/memory_snapshot';
const mm = require('mm');
const nodeFs = require('fs');
const diskFs = require('mz/fs');
const { rimraf } = require('mz-modules');

const noop = { info() {}, warn() {}, error() {} };

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FixtureOptions {
  transport?: ControlledConfigTransport;
  snapshot?: MemorySnapshot;
  proxy?: GrpcConfigProxy;
  namespace?: string;
  snapshotKey?: (dataId: string, group: string) => string;
  clock?: FakeClock;
  onLocalRead?: (info: LocalReadInfo) => void;
}

function makePipeline(options: FixtureOptions = {}) {
  const transport = options.transport ?? new ControlledConfigTransport();
  const snapshot = options.snapshot ?? new MemorySnapshot();
  const namespace = options.namespace ?? 'public';
  const proxy =
    options.proxy ?? new GrpcConfigProxy({ transportClient: transport, namespace, logger: noop });
  const clock = options.clock ?? new FakeClock();
  const errors: unknown[] = [];
  const localReads: LocalReadInfo[] = [];
  const pipeline = new ConfigPipeline({
    transport,
    proxy,
    snapshot,
    namespace,
    snapshotKey: options.snapshotKey ?? ((dataId, group) => `${group}/${dataId}`),
    onError: (error) => errors.push(error),
    onLocalRead: options.onLocalRead ?? ((info) => localReads.push(info)),
    logger: noop,
    timers: clock,
  });
  return { transport, snapshot, proxy, clock, errors, localReads, pipeline };
}

function entriesSize(pipeline: ConfigPipeline): number {
  return (pipeline as unknown as { _entries: Map<string, unknown> })._entries.size;
}

describe('ConfigPipeline read path', () => {
  it('CFG-04: returns failover content without querying the server', async () => {
    const { transport, snapshot, localReads, pipeline } = makePipeline();
    snapshot.setFailover('g/d', 'F');
    transport.autoRespond = () => ({ resultCode: 200, content: 'S' });

    const result = await pipeline.getConfig('d', 'g');

    assert.strictEqual(result, 'F');
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'failover' },
    ]);
  });

  it('CFG-05: saves server content and encryptedDataKey as an atomic snapshot record', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    transport.autoRespond = () => ({
      resultCode: 200,
      content: 'S',
      encryptedDataKey: 'edk-1',
      contentType: 'yaml',
    });

    const result = await pipeline.getConfig('d', 'g');

    assert.strictEqual(result, 'S');
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'S');
    assert.deepStrictEqual(snapshot.records.get('g/d'), {
      content: 'S',
      encryptedDataKey: 'edk-1',
    });
    assert.deepStrictEqual(localReads, []);
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-06: returns null and deletes the snapshot when the server reports not found', async () => {
    const { transport, snapshot, pipeline } = makePipeline();
    snapshot.snapshots.set('g/d', 'stale');
    transport.autoRespond = () => ({ resultCode: 500, errorCode: 300, message: 'not exist' });
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'counter',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });

    const result = await pipeline.getConfig('d', 'g');

    assert.strictEqual(result, null);
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    assert.strictEqual(filterCalls, 0);
  });

  it('CFG-76: a confirmed deletion resolves null while a rolled-back snapshot remains for a later offline client', async () => {
    const cacheDir = path.join(__dirname, '.cache-delete-rollback');
    await rimraf(cacheDir);
    const configuration = createDefaultConfiguration({ cacheDir });
    const diskSnapshot = new Snapshot({ configuration });
    await diskSnapshot.ready();
    try {
      await diskSnapshot.saveSnapshotRecord('g/d', {
        content: 'A',
        encryptedDataKey: 'KA',
      });
      const rawPath = (
        diskSnapshot as unknown as { getSnapshotFile(key: string): string }
      ).getSnapshotFile('g/d');
      const sidecarPath = (
        diskSnapshot as unknown as { getEncryptedDataKeySnapshotFile(key: string): string }
      ).getEncryptedDataKeySnapshotFile('g/d');
      const { transport, pipeline } = makePipeline({
        snapshot: diskSnapshot as unknown as MemorySnapshot,
      });
      transport.autoRespond = () => ({ resultCode: 500, errorCode: 300, message: 'not exist' });
      let snapshotError: unknown;
      const onError = (err: unknown) => {
        snapshotError = err;
      };
      diskSnapshot.on('error', onError);
      const originalUnlink = nodeFs.unlink;
      mm(nodeFs, 'unlink', (filepath: string, callback: (err?: Error | null) => void) => {
        if (String(filepath) === sidecarPath) {
          const err = new Error('sidecar delete failed') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          callback(err);
          return;
        }
        originalUnlink.call(nodeFs, filepath, callback);
      });
      let result: string | null;
      try {
        result = await pipeline.getConfig('d', 'g');
      } finally {
        mm.restore();
        diskSnapshot.off('error', onError);
      }

      assert.strictEqual(result, null, 'the server-confirmed deletion resolves null');
      assert(snapshotError instanceof Error);
      assert.strictEqual(snapshotError.name, 'SnapshotDeleteError');
      assert.strictEqual((snapshotError as NodeJS.ErrnoException).code, 'EACCES');
      assert.strictEqual(await diskFs.readFile(rawPath, 'utf8'), 'A');

      const fresh = new Snapshot({
        configuration: createDefaultConfiguration({ cacheDir }),
      });
      assert.deepStrictEqual(await fresh.getSnapshotRecord('g/d'), {
        content: 'A',
        encryptedDataKey: 'KA',
      });
    } finally {
      await rimraf(cacheDir);
    }
  });

  it('CFG-07: falls back to the snapshot on query failure and reports the error', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    await snapshot.save('g/d', 'cached');
    const connectionError = new NacosConnectionError('down');

    const pending = pipeline.getConfig('d', 'g');
    await flush();
    const request = transport.lastRequest('ConfigQueryRequest');
    assert(request, 'expected a ConfigQueryRequest');
    assert.strictEqual(transport.lastPendingIndex(), 0);
    transport.fail(transport.lastPendingIndex(), connectionError);
    const result = await pending;

    assert.strictEqual(result, 'cached');
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'snapshot' },
    ]);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0], connectionError);
  });

  it('CFG-08: rejects with the query error when no snapshot exists', async () => {
    const { transport, localReads, pipeline } = makePipeline();
    transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };

    await assert.rejects(pipeline.getConfig('d', 'g'), NacosConnectionError);
    assert.deepStrictEqual(localReads, []);
  });

  it('CFG-09: rejects with NacosAuthError on 401/403 and preserves the snapshot', async () => {
    for (const response of [
      { resultCode: 401, errorCode: 401, message: 'no' },
      { resultCode: 403, errorCode: 403, message: 'no' },
    ]) {
      const { transport, snapshot, localReads, pipeline } = makePipeline();
      await snapshot.save('g/d', 'stale');
      transport.autoRespond = () => response;
      let filterCalls = 0;
      pipeline.addConfigFilter({
        name: 'counter',
        order: 1,
        onResponse: () => {
          filterCalls += 1;
        },
      });

      await assert.rejects(pipeline.getConfig('d', 'g'), NacosAuthError);
      assert.strictEqual(snapshot.snapshots.get('g/d'), 'stale');
      assert.deepStrictEqual(localReads, []);
      assert.strictEqual(filterCalls, 0);
    }
  });

  it('CFG-10: propagates filter errors without switching source', async () => {
    const failingFilter: ConfigFilter = {
      name: 'boom',
      order: 1,
      onResponse: () => {
        throw new Error('filter boom');
      },
    };

    const failoverFixture = makePipeline();
    failoverFixture.snapshot.setFailover('g/d', 'F');
    failoverFixture.transport.autoRespond = () => ({ resultCode: 200, content: 'S' });
    failoverFixture.pipeline.addConfigFilter(failingFilter);
    await assert.rejects(failoverFixture.pipeline.getConfig('d', 'g'), /filter boom/);
    assert.strictEqual(failoverFixture.transport.requests.length, 0);
    assert.strictEqual(failoverFixture.transport.autoRequests.length, 0);
    assert.deepStrictEqual(failoverFixture.localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'failover' },
    ]);

    const serverFixture = makePipeline();
    serverFixture.transport.autoRespond = () => ({ resultCode: 200, content: 'raw' });
    serverFixture.pipeline.addConfigFilter(failingFilter);
    await assert.rejects(serverFixture.pipeline.getConfig('d', 'g'), /filter boom/);
    assert.strictEqual(serverFixture.snapshot.snapshots.get('g/d'), 'raw');
    assert.strictEqual(serverFixture.localReads.length, 0);
    assert.deepStrictEqual(serverFixture.errors, []);
  });

  it('CFG-19: failover wins over an auth rejection without sending a query', async () => {
    const { transport, snapshot, localReads, pipeline } = makePipeline();
    snapshot.setFailover('g/d', 'FO');
    transport.autoRespond = () => ({ resultCode: 403, errorCode: 403, message: 'no' });

    const result = await pipeline.getConfig('d', 'g');

    assert.strictEqual(result, 'FO');
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'failover' },
    ]);
  });

  it('CFG-17: persists and reads back an empty configuration', async () => {
    const first = makePipeline();
    first.transport.autoRespond = () => ({ resultCode: 200, content: '' });

    const result = await first.pipeline.getConfig('d', 'g');

    assert.strictEqual(result, '');
    assert.strictEqual(first.snapshot.snapshots.has('g/d'), true);
    assert.strictEqual(first.snapshot.snapshots.get('g/d'), '');

    const second = makePipeline({ snapshot: first.snapshot });
    second.transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };
    const fallback = await second.pipeline.getConfig('d', 'g');

    assert.strictEqual(fallback, '');
    assert.strictEqual(second.localReads[0].source, 'snapshot');
  });

  it('CFG-60: preserves the content/encryptedDataKey pair through the snapshot', async () => {
    const first = makePipeline();
    first.transport.autoRespond = () => ({
      resultCode: 200,
      content: 'CIPHER',
      encryptedDataKey: 'EDK-9',
    });
    assert.strictEqual(await first.pipeline.getConfig('d', 'g'), 'CIPHER');

    const second = makePipeline({ snapshot: first.snapshot });
    second.transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };
    let seen: { content?: string; encryptedDataKey?: string; source?: string } | null = null;
    second.pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        seen = {
          content: ctx.content,
          encryptedDataKey: ctx.encryptedDataKey,
          source: ctx.source,
        };
        ctx.content = `transformed:${ctx.content}`;
      },
    });

    const result = await second.pipeline.getConfig('d', 'g');

    assert.strictEqual(result, 'transformed:CIPHER');
    assert.deepStrictEqual(seen, {
      content: 'CIPHER',
      encryptedDataKey: 'EDK-9',
      source: 'snapshot',
    });
  });

  it('CFG-43: reports the content source to filters for failover, server and snapshot reads', async () => {
    const { transport, snapshot, pipeline } = makePipeline();
    const sources: Array<string | undefined> = [];
    pipeline.addConfigFilter({
      name: 'sources',
      order: 1,
      onResponse: (ctx) => {
        sources.push(ctx.source);
      },
    });

    snapshot.setFailover('g/d', 'FO');
    transport.autoRespond = () => ({ resultCode: 200, content: 'S' });
    await pipeline.getConfig('d', 'g');
    snapshot.removeFailover('g/d');

    await pipeline.getConfig('d', 'g');
    transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };
    await pipeline.getConfig('d', 'g');

    assert.deepStrictEqual(sources, ['failover', 'server', 'snapshot']);
  });

  it('CFG-44: never stores filter-transformed content in the snapshot', async () => {
    const first = makePipeline();
    first.transport.autoRespond = () => ({ resultCode: 200, content: 'raw' });
    first.pipeline.addConfigFilter({
      name: 'transform',
      order: 1,
      onResponse: (ctx) => {
        ctx.content = 'transformed';
      },
    });

    const result = await first.pipeline.getConfig('d', 'g');

    assert.strictEqual(result, 'transformed');
    assert.strictEqual(first.snapshot.snapshots.get('g/d'), 'raw');

    const second = makePipeline({ snapshot: first.snapshot });
    second.transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };
    assert.strictEqual(await second.pipeline.getConfig('d', 'g'), 'raw');
  });

  it('CFG-34: keeps the previous complete snapshot when the new snapshot write fails', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    let server: { content: string } | NacosConnectionError = { content: 'v1' };
    transport.autoRespond = () => {
      if (server instanceof NacosConnectionError) throw server;
      return { resultCode: 200, content: server.content };
    };

    assert.strictEqual(await pipeline.getConfig('d', 'g'), 'v1');
    const writeError = new Error('snapshot write failed');
    snapshot.failSave = () => writeError;
    server = { content: 'v2' };
    assert.strictEqual(await pipeline.getConfig('d', 'g'), 'v2');
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0], writeError);
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'v1');

    server = new NacosConnectionError('down');
    assert.strictEqual(await pipeline.getConfig('d', 'g'), 'v1');
    assert.strictEqual(localReads[localReads.length - 1].source, 'snapshot');
  });

  it('CFG-78: stops a throwing localRead observer from failing snapshot fallback', async () => {
    const observerFailure = new Error('localRead observer failed');
    const { transport, snapshot, errors, pipeline } = makePipeline({
      onLocalRead: () => {
        throw observerFailure;
      },
    });
    await snapshot.save('g/d', 'cached');
    const connectionError = new NacosConnectionError('down');
    transport.autoRespond = () => {
      throw connectionError;
    };

    assert.strictEqual(await pipeline.getConfig('d', 'g'), 'cached');
    assert.deepStrictEqual(errors, [connectionError, observerFailure]);
  });

  it('CFG-78: stops a throwing localRead observer from rejecting failover reads', async () => {
    const observerFailure = new Error('localRead observer failed');
    const { snapshot, errors, pipeline } = makePipeline({
      onLocalRead: () => {
        throw observerFailure;
      },
    });
    snapshot.setFailover('g/d', 'F');

    assert.strictEqual(await pipeline.getConfig('d', 'g'), 'F');
    assert.deepStrictEqual(errors, [observerFailure]);
  });

  it('LC-06: getConfig and remove reject after close without snapshot, proxy, filter or local-read work', async () => {
    const { transport, snapshot, localReads, errors, pipeline } = makePipeline();
    await snapshot.save('g/d', 'cached');
    snapshot.setFailover('g/d', 'F');
    let snapshotCalls = 0;
    const original = {
      get: snapshot.get.bind(snapshot),
      getSnapshotRecord: snapshot.getSnapshotRecord.bind(snapshot),
      save: snapshot.save.bind(snapshot),
      saveSnapshotRecord: snapshot.saveSnapshotRecord.bind(snapshot),
      delete: snapshot.delete.bind(snapshot),
      getFailover: snapshot.getFailover.bind(snapshot),
      getFailoverMtime: snapshot.getFailoverMtime.bind(snapshot),
    };
    snapshot.get = async (key) => {
      snapshotCalls += 1;
      return original.get(key);
    };
    snapshot.getSnapshotRecord = async (key) => {
      snapshotCalls += 1;
      return original.getSnapshotRecord(key);
    };
    snapshot.save = async (key, value) => {
      snapshotCalls += 1;
      return original.save(key, value);
    };
    snapshot.saveSnapshotRecord = async (key, record) => {
      snapshotCalls += 1;
      return original.saveSnapshotRecord(key, record);
    };
    snapshot.delete = async (key) => {
      snapshotCalls += 1;
      return original.delete(key);
    };
    snapshot.getFailover = async (key) => {
      snapshotCalls += 1;
      return original.getFailover(key);
    };
    snapshot.getFailoverMtime = async (key) => {
      snapshotCalls += 1;
      return original.getFailoverMtime(key);
    };
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'counter',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    pipeline.close();

    await assert.rejects(pipeline.getConfig('d', 'g'), NacosConnectionError);
    await assert.rejects(pipeline.remove('d', 'g'), NacosConnectionError);

    assert.strictEqual(snapshotCalls, 0);
    assert.strictEqual(filterCalls, 0);
    assert.deepStrictEqual(localReads, []);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'cached');
    assert.deepStrictEqual(errors, []);
  });

  it('LC-06: in-flight getConfig and remove reject with NacosConnectionError when close is called', async () => {
    const readEnv = makePipeline();
    let filterCalls = 0;
    readEnv.pipeline.addConfigFilter({
      name: 'counter',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const getPromise = readEnv.pipeline.getConfig('d', 'g');
    await flush();
    assert.strictEqual(readEnv.transport.requests.length, 1);
    assert.strictEqual(readEnv.transport.requests[0].type, 'ConfigQueryRequest');

    readEnv.pipeline.close();
    readEnv.transport.respond(0, { resultCode: 200, content: 'late' });

    await assert.rejects(getPromise, NacosConnectionError);
    assert.strictEqual(filterCalls, 0);
    assert.strictEqual(readEnv.snapshot.snapshots.has('g/d'), false);
    assert.deepStrictEqual(readEnv.localReads, []);
    assert.deepStrictEqual(readEnv.errors, []);

    const removeEnv = makePipeline();
    await removeEnv.snapshot.save('g/d', 'cached');
    const removePromise = removeEnv.pipeline.remove('d', 'g');
    await flush();
    assert.strictEqual(removeEnv.transport.requests.length, 1);
    assert.strictEqual(removeEnv.transport.requests[0].type, 'ConfigRemoveRequest');

    removeEnv.pipeline.close();
    removeEnv.transport.respond(0, { resultCode: 200 });

    await assert.rejects(removePromise, NacosConnectionError);
    assert.strictEqual(removeEnv.snapshot.snapshots.get('g/d'), 'cached');
    assert.deepStrictEqual(removeEnv.errors, []);
  });

  it('CFG-13: snapshot lock serializes a pending subscription save before a newer getConfig save', async () => {
    const { transport, snapshot, pipeline, errors } = makePipeline();
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.requests[0].type, 'ConfigQueryRequest');

    let saveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const gate = deferred();
    const originalSave = snapshot.saveSnapshotRecord.bind(snapshot);
    let gateArmed = true;
    snapshot.saveSnapshotRecord = async (key, record) => {
      if (gateArmed) {
        gateArmed = false;
        saveStarted();
        await gate.promise;
      }
      await originalSave(key, record);
    };

    transport.respond(0, { resultCode: 200, content: 'old' });
    await started;
    // The subscription snapshot save holds the snapshot lock; getConfig must wait.
    const getPromise = pipeline.getConfig('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 1);

    gate.resolve();
    await flush();
    const queryIndex = transport.requests.findIndex(
      (request) => !request.settled && request.type === 'ConfigQueryRequest',
    );
    assert(queryIndex >= 0, 'expected getConfig to query the server after the lock is released');
    transport.respond(queryIndex, { resultCode: 200, content: 'new' });
    assert.strictEqual(await getPromise, 'new');
    await flush();

    assert.strictEqual(snapshot.snapshots.get('g/d'), 'new');
    assert.deepStrictEqual(received, ['old']);
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-02: snapshot lock serializes a pending subscription save before remove deletes the snapshot', async () => {
    const { transport, snapshot, pipeline, errors } = makePipeline();
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(transport.requests.length, 1);

    let saveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const gate = deferred();
    const originalSave = snapshot.saveSnapshotRecord.bind(snapshot);
    let gateArmed = true;
    snapshot.saveSnapshotRecord = async (key, record) => {
      if (gateArmed) {
        gateArmed = false;
        saveStarted();
        await gate.promise;
      }
      await originalSave(key, record);
    };

    transport.respond(0, { resultCode: 200, content: 'from-sub' });
    await started;
    const removePromise = pipeline.remove('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(
      transport.requests.some((request) => request.type === 'ConfigRemoveRequest'),
      false,
    );

    gate.resolve();
    await flush();
    const removeIndex = transport.requests.findIndex(
      (request) => !request.settled && request.type === 'ConfigRemoveRequest',
    );
    assert(removeIndex >= 0, 'expected remove to proceed after the pending snapshot save');
    assert.strictEqual(
      transport.requests.filter((request) => request.type === 'ConfigBatchListenRequest').length,
      0,
      'the superseded subscription query must not schedule a listen',
    );
    transport.respond(removeIndex, { resultCode: 200 });
    assert.strictEqual(await removePromise, true);
    await flush();

    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-10: a slow getConfig filter does not block remove or snapshot deletion for the same key', async () => {
    const { transport, snapshot, pipeline, errors } = makePipeline();
    const filterStarted = deferred();
    const filterGate = deferred();
    pipeline.addConfigFilter({
      name: 'slow-response',
      order: 1,
      onResponse: async (ctx) => {
        if (ctx.source === 'server') {
          filterStarted.resolve();
          await filterGate.promise;
        }
      },
    });

    const getPromise = pipeline.getConfig('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.requests[0].type, 'ConfigQueryRequest');
    transport.respond(0, { resultCode: 200, content: 'server-value' });
    await filterStarted.promise;

    const removePromise = pipeline.remove('d', 'g');
    await flush();
    const removeIndex = transport.requests.findIndex(
      (request) => !request.settled && request.type === 'ConfigRemoveRequest',
    );
    assert(removeIndex >= 0, 'remove must not wait for a slow response filter');
    transport.respond(removeIndex, { resultCode: 200 });
    assert.strictEqual(await removePromise, true);
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);

    filterGate.resolve();
    assert.strictEqual(await getPromise, 'server-value');
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-30: unsubscribe or close during a pending snapshot save drops commit and delivery', async () => {
    for (const action of ['unsubscribe', 'close'] as const) {
      const { transport, snapshot, pipeline, errors } = makePipeline();
      let filterCalls = 0;
      pipeline.addConfigFilter({
        name: 'counter',
        order: 1,
        onResponse: () => {
          filterCalls += 1;
        },
      });
      const received: Array<string | null> = [];
      pipeline.subscribe('d', 'g', (content) => {
        received.push(content);
      });
      await flush();
      assert.strictEqual(transport.requests.length, 1);

      let saveStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        saveStarted = resolve;
      });
      const gate = deferred();
      const originalSave = snapshot.saveSnapshotRecord.bind(snapshot);
      snapshot.saveSnapshotRecord = async (key, record) => {
        saveStarted();
        await gate.promise;
        await originalSave(key, record);
      };

      transport.respond(0, { resultCode: 200, content: 'v2' });
      await started;
      if (action === 'unsubscribe') {
        pipeline.unSubscribe('d', 'g');
      } else {
        pipeline.close();
      }
      await flush();
      gate.resolve();
      await flush();

      assert.deepStrictEqual(received, [], `${action}: listener must not be called`);
      assert.strictEqual(filterCalls, 0, `${action}: filter must not run`);
      assert.strictEqual(entriesSize(pipeline), 0, `${action}: entry must not survive`);
      assert.strictEqual(
        snapshot.snapshots.has('g/d'),
        false,
        `${action}: snapshot must roll back`,
      );
      assert.strictEqual(
        snapshot.records.has('g/d'),
        false,
        `${action}: paired record must roll back`,
      );
      assert.strictEqual(
        transport.requests.filter(
          (request) =>
            request.type === 'ConfigBatchListenRequest' && request.message.listen === true,
        ).length,
        0,
        `${action}: no listen may be registered for a dropped commit`,
      );
      assert.deepStrictEqual(errors, [], `${action}: no error reported`);
    }
  });

  it('CFG-73: JSON content that looks like the old envelope stays intact in snapshot fallback', async () => {
    const content =
      '{"__nacos_snapshot_v1__":1,"content":"user-value","encryptedDataKey":"user-key-field"}';
    const first = makePipeline();
    first.transport.autoRespond = () => ({ resultCode: 200, content });
    assert.strictEqual(await first.pipeline.getConfig('d', 'g'), content);

    const second = makePipeline({ snapshot: first.snapshot });
    second.transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };
    let seen: { content?: string; encryptedDataKey?: string; source?: string } | null = null;
    second.pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        seen = {
          content: ctx.content,
          encryptedDataKey: ctx.encryptedDataKey,
          source: ctx.source,
        };
      },
    });

    assert.strictEqual(await second.pipeline.getConfig('d', 'g'), content);
    assert.deepStrictEqual(seen, {
      content,
      encryptedDataKey: undefined,
      source: 'snapshot',
    });
  });

  it('CFG-73: raw legacy snapshot JSON is returned unchanged when no sidecar exists', async () => {
    const content =
      '{"__nacos_snapshot_v1__":1,"content":"legacy-value","encryptedDataKey":"legacy-key"}';
    const { transport, snapshot, localReads, pipeline } = makePipeline();
    await snapshot.save('g/d', content);
    transport.autoRespond = () => {
      throw new NacosConnectionError('down');
    };

    assert.strictEqual(await pipeline.getConfig('d', 'g'), content);
    assert.strictEqual(localReads[0].source, 'snapshot');
    assert.deepStrictEqual(snapshot.records.get('g/d'), undefined);
  });

  it('CFG-74: a direct getConfig query response from a stale epoch is not saved or returned as server content', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    await snapshot.save('g/d', 'old');

    const pending = pipeline.getConfig('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.lastRequest()?.type, 'ConfigQueryRequest');

    transport.disconnect();
    transport.respond(0, { resultCode: 200, content: 'stale' });

    assert.strictEqual(await pending, 'old');
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'old');
    assert.strictEqual(errors.length, 1);
    assert(errors[0] instanceof NacosConnectionError);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'snapshot' },
    ]);
  });

  it('CFG-74: stale epoch observed after a direct snapshot save restores the previous pair', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    await snapshot.saveSnapshotRecord('g/d', { content: 'old', encryptedDataKey: 'old-key' });
    let saveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const gate = deferred();
    const originalSave = snapshot.saveSnapshotRecord.bind(snapshot);
    let gateArmed = true;
    snapshot.saveSnapshotRecord = async (key, record) => {
      if (gateArmed) {
        gateArmed = false;
        saveStarted();
        await gate.promise;
      }
      await originalSave(key, record);
    };

    const pending = pipeline.getConfig('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.lastRequest()?.type, 'ConfigQueryRequest');
    transport.respond(0, { resultCode: 200, content: 'stale', encryptedDataKey: 'stale-key' });
    await started;
    transport.disconnect();
    await flush();
    gate.resolve();

    assert.strictEqual(await pending, 'old');
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'old');
    assert.deepStrictEqual(snapshot.records.get('g/d'), {
      content: 'old',
      encryptedDataKey: 'old-key',
    });
    assert.deepStrictEqual(await snapshot.getSnapshotRecord('g/d'), {
      content: 'old',
      encryptedDataKey: 'old-key',
    });
    assert.strictEqual(errors.length, 1);
    assert(errors[0] instanceof NacosConnectionError);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'snapshot' },
    ]);
  });

  it('CFG-74: stale epoch observed after a direct snapshot delete restores the previous pair', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    await snapshot.saveSnapshotRecord('g/d', { content: 'old', encryptedDataKey: 'old-key' });
    let deleteStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      deleteStarted = resolve;
    });
    const gate = deferred();
    const originalDelete = snapshot.delete.bind(snapshot);
    let gateArmed = true;
    snapshot.delete = async (key) => {
      if (gateArmed) {
        gateArmed = false;
        deleteStarted();
        await gate.promise;
      }
      await originalDelete(key);
    };

    const pending = pipeline.getConfig('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.lastRequest()?.type, 'ConfigQueryRequest');
    transport.respond(0, { resultCode: 500, errorCode: 300, message: 'not exist' });
    await started;
    transport.disconnect();
    await flush();
    gate.resolve();

    assert.strictEqual(await pending, 'old');
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'old');
    assert.deepStrictEqual(snapshot.records.get('g/d'), {
      content: 'old',
      encryptedDataKey: 'old-key',
    });
    assert.strictEqual(errors.length, 1);
    assert(errors[0] instanceof NacosConnectionError);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'snapshot' },
    ]);
  });

  it('CFG-74 / LC-06: close during a direct snapshot save restores the previous pair and rejects', async () => {
    const { transport, snapshot, errors, localReads, pipeline } = makePipeline();
    await snapshot.saveSnapshotRecord('g/d', { content: 'old', encryptedDataKey: 'old-key' });
    let saveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const gate = deferred();
    const originalSave = snapshot.saveSnapshotRecord.bind(snapshot);
    let gateArmed = true;
    snapshot.saveSnapshotRecord = async (key, record) => {
      if (gateArmed) {
        gateArmed = false;
        saveStarted();
        await gate.promise;
      }
      await originalSave(key, record);
    };

    const pending = pipeline.getConfig('d', 'g');
    await flush();
    transport.respond(0, { resultCode: 200, content: 'new', encryptedDataKey: 'new-key' });
    await started;
    pipeline.close();
    await flush();
    gate.resolve();

    await assert.rejects(pending, NacosConnectionError);
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'old');
    assert.deepStrictEqual(snapshot.records.get('g/d'), {
      content: 'old',
      encryptedDataKey: 'old-key',
    });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(localReads, []);
  });

  it('rawContentMd5: hashes content and maps null to an empty string', () => {
    assert.strictEqual(rawContentMd5(null), '');
    assert.notStrictEqual(rawContentMd5(''), '');
    assert.strictEqual(rawContentMd5('abc'), '900150983cd24fb0d6963f7d28e17f72');
  });

  describe('remove', () => {
    it('Regression: remove preserves the snapshot when proxy.remove resolves false', async () => {
      const { snapshot, proxy, pipeline } = makePipeline();
      await snapshot.save('g/d', 'cached');
      let received: unknown[] = [];
      proxy.remove = async (...args: unknown[]) => {
        received = args;
        return false;
      };

      const removed = await pipeline.remove('d', 'g');

      assert.strictEqual(removed, false);
      assert.deepStrictEqual(received, ['d', 'g', 'public']);
      assert.strictEqual(snapshot.snapshots.get('g/d'), 'cached');
    });

    it('Regression: remove deletes the snapshot when proxy.remove resolves true', async () => {
      const { transport, snapshot, pipeline } = makePipeline();
      await snapshot.save('g/d', 'cached');

      const pending = pipeline.remove('d', 'g');
      await flush();
      assert.strictEqual(transport.lastRequest()?.type, 'ConfigRemoveRequest');
      transport.respondLast({ resultCode: 200 });

      assert.strictEqual(await pending, true);
      assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    });

    it('Regression: remove waits for an in-flight get and leaves no resurrected snapshot', async () => {
      const { transport, snapshot, localReads, pipeline } = makePipeline();
      await snapshot.save('g/d', 'old');

      const getPromise = pipeline.getConfig('d', 'g');
      await flush();
      assert.strictEqual(transport.requests.length, 1);
      assert.strictEqual(transport.lastRequest()?.type, 'ConfigQueryRequest');

      const removePromise = pipeline.remove('d', 'g');
      await flush();
      assert.strictEqual(transport.requests.length, 1);

      transport.respond(0, { resultCode: 200, content: 'new' });
      assert.strictEqual(await getPromise, 'new');
      await flush();

      assert.strictEqual(transport.lastRequest()?.type, 'ConfigRemoveRequest');
      transport.respondLast({ resultCode: 200 });
      assert.strictEqual(await removePromise, true);
      assert.strictEqual(snapshot.snapshots.has('g/d'), false);
      assert.deepStrictEqual(localReads, []);
    });
  });
});
