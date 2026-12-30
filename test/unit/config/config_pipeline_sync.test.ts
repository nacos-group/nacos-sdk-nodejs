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
import { ConfigFilterContext } from '../../../packages/client/src/config/config_filter';
import {
  CONFIG_FULL_SYNC_INTERVAL_MS,
  CONFIG_PERIODIC_CHECK_INTERVAL_MS,
  ConfigPipeline,
  rawContentMd5,
} from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { ConfigListener } from '../../../packages/client/src/config/interface';
import { NacosConnectionError } from '../../../packages/client/src/common/errors';
import {
  ControlledConfigTransport,
  ControlledRequest,
} from '../../support/config_controlled_transport';
import { FakeClock, flush } from '../../support/fake_clock';
import { MemorySnapshot } from '../../support/memory_snapshot';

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

interface TestEntryState {
  record: {
    content: string | null;
    md5: string;
    source: string;
    encryptedDataKey?: string;
  } | null;
  version: number;
  consistentWithServer: boolean;
  usingFailover: boolean;
  failoverRecoveryPending: boolean;
  failoverReadPending: boolean;
  failoverMtime: number | null;
  listenMd5: string | null;
  listeners: Array<{ fn: ConfigListener; deliveredMd5: string | null }>;
  querySeq: number;
  retryTimer: NodeJS.Timeout | null;
  nonRetryableVersion: number | null;
}

interface InternalPipeline {
  _entries: Map<string, TestEntryState>;
  periodicCheck(): Promise<void>;
  fullSync(): Promise<void>;
}

function makePipeline(options: { snapshot?: MemorySnapshot; namespace?: string } = {}) {
  const transport = new ControlledConfigTransport();
  const snapshot = options.snapshot ?? new MemorySnapshot();
  const namespace = options.namespace ?? 'public';
  const proxy = new GrpcConfigProxy({ transportClient: transport, namespace, logger: noop });
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const warnings: string[] = [];
  const logger = {
    info() {},
    warn: (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    },
    error: (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    },
  };
  const pipeline = new ConfigPipeline({
    transport,
    proxy,
    snapshot,
    namespace,
    snapshotKey: (dataId, group) => `${group}/${dataId}`,
    onError: (error) => errors.push(error),
    onLocalRead: () => {},
    logger,
    timers: clock,
  });
  return { pipeline, transport, proxy, snapshot, namespace, clock, errors, warnings };
}

function internalOf(pipeline: ConfigPipeline): InternalPipeline {
  return pipeline as unknown as InternalPipeline;
}

function entryOf(pipeline: ConfigPipeline, key = 'd@@g'): TestEntryState {
  const entry = internalOf(pipeline)._entries.get(key);
  assert(entry, `expected entry ${key} to exist`);
  return entry;
}

function pendingIndexes(transport: ControlledConfigTransport, type: string): number[] {
  const indexes: number[] = [];
  for (let index = 0; index < transport.requests.length; index += 1) {
    const request = transport.requests[index];
    if (!request.settled && request.type === type) indexes.push(index);
  }
  return indexes;
}

function pendingIndex(transport: ControlledConfigTransport, type: string, occurrence = 0): number {
  const indexes = pendingIndexes(transport, type);
  const index = indexes[occurrence];
  assert(
    index !== undefined,
    `expected pending ${type} #${occurrence}, found ${indexes.length} pending`,
  );
  return index;
}

function pendingMessages(transport: ControlledConfigTransport, type: string): unknown[] {
  return pendingIndexes(transport, type).map((index) => transport.requests[index].message);
}

function pendingRequests(transport: ControlledConfigTransport, type: string): ControlledRequest[] {
  return pendingIndexes(transport, type).map((index) => transport.requests[index]);
}

async function respondPending(
  transport: ControlledConfigTransport,
  type: string,
  body: unknown,
  occurrence = 0,
): Promise<void> {
  transport.respond(pendingIndex(transport, type, occurrence), body);
  await flush();
}

async function failPending(
  transport: ControlledConfigTransport,
  type: string,
  error: Error,
  occurrence = 0,
): Promise<void> {
  transport.fail(pendingIndex(transport, type, occurrence), error);
  await flush();
}

function activeDelays(clock: FakeClock): number[] {
  return clock.timers
    .filter((timer) => !timer.cleared)
    .sort((a, b) => a.due - b.due || a.id - b.id)
    .map((timer) => timer.delay);
}

async function tick(clock: FakeClock, ms: number): Promise<void> {
  await clock.advance(ms);
  await flush();
}

async function confirmListen(
  env: ReturnType<typeof makePipeline>,
  expectedMd5: string,
  dataId = 'd',
  group = 'g',
): Promise<void> {
  const index = pendingIndex(env.transport, 'ConfigBatchListenRequest');
  const message = env.transport.requests[index].message;
  assert.strictEqual(message.listen, true);
  assert.deepStrictEqual(message.configListenContexts, [
    { dataId, group, tenant: env.namespace, md5: expectedMd5 },
  ]);
  env.transport.respond(index, { resultCode: 200, changedConfigs: [] });
  await flush();
}

async function subscribeAndConfirm(
  env: ReturnType<typeof makePipeline>,
  listener: ConfigListener,
  content: string,
  dataId = 'd',
  group = 'g',
): Promise<void> {
  env.pipeline.subscribe(dataId, group, listener);
  await flush();
  await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content });
  await confirmListen(env, rawContentMd5(content), dataId, group);
}

async function seedSnapshot(
  env: ReturnType<typeof makePipeline>,
  listener: ConfigListener,
  content: string,
  dataId = 'd',
  group = 'g',
): Promise<void> {
  await env.snapshot.save(`${group}/${dataId}`, content);
  env.pipeline.subscribe(dataId, group, listener);
  await flush();
  await failPending(env.transport, 'ConfigQueryRequest', new NacosConnectionError('down'));
}

describe('ConfigPipeline sync, failover transitions, connection signals and timers', () => {
  it('CFG-11: pushes trigger a server query and re-register the listen md5', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);

    const ack = await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    assert.strictEqual(ack.__type, 'ConfigChangeNotifyResponse');
    assert.strictEqual(ack.resultCode, 200);
    await flush();
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    assert.deepStrictEqual(env.transport.requests[queryIndex].message, {
      dataId: 'd',
      group: 'g',
      tenant: 'public',
    });
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, false);

    env.transport.respond(queryIndex, { resultCode: 200, content: 'v2' });
    await flush();
    assert.deepStrictEqual(received, ['v1', 'v2']);
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    const rebuiltIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[rebuiltIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v2') },
    ]);
    env.transport.respond(rebuiltIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v2'));
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-11: treats empty and public tenants as equivalent and ignores other tenants', async () => {
    const env = makePipeline({ namespace: '' });
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));

    await env.transport.push({ dataId: 'd', group: 'g', tenant: '' });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'v2' });
    await confirmListen(env, rawContentMd5('v2'));
    assert.deepStrictEqual(received, ['v1', 'v2']);

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.respond(queryIndex, { resultCode: 200, content: 'v2' });
    await flush();
    assert.deepStrictEqual(received, ['v1', 'v2']);
    await confirmListen(env, rawContentMd5('v2'));

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'other' });
    await flush();
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigQueryRequest').length, 0);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-12: a changedConfigs listen response triggers a query and delivery', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await seedSnapshot(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, false);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, null);
    assert.strictEqual(env.errors.length, 1);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    env.transport.respond(listenIndex, {
      resultCode: 200,
      changedConfigs: [{ dataId: 'd', group: 'g', tenant: 'public' }],
    });
    await flush();
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.respond(queryIndex, { resultCode: 200, content: 'v2' });
    await flush();
    assert.deepStrictEqual(received, ['v1', 'v2']);
    const rebuiltIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[rebuiltIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v2') },
    ]);
    env.transport.respond(rebuiltIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v2'));
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(env.errors.length, 1);
  });

  async function runOverlap(order: 'a-first' | 'b-first'): Promise<Array<string | null>> {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const queryIndexes = pendingIndexes(env.transport, 'ConfigQueryRequest');
    assert.strictEqual(queryIndexes.length, 2);
    const [indexA, indexB] = queryIndexes;

    if (order === 'a-first') {
      env.transport.respond(indexA, { resultCode: 200, content: 'old' });
      await flush();
      assert.deepStrictEqual(received, ['v1']);
      assert.strictEqual(entryOf(env.pipeline).record?.content, 'v1');
      assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
      env.transport.respond(indexB, { resultCode: 200, content: 'new' });
      await flush();
      assert.deepStrictEqual(received, ['v1', 'new']);
      assert.strictEqual(entryOf(env.pipeline).record?.content, 'new');
      await confirmListen(env, rawContentMd5('new'));
    } else {
      env.transport.respond(indexB, { resultCode: 200, content: 'new' });
      await flush();
      assert.deepStrictEqual(received, ['v1', 'new']);
      env.transport.respond(indexA, { resultCode: 200, content: 'old' });
      await flush();
      assert.deepStrictEqual(received, ['v1', 'new']);
      assert.strictEqual(entryOf(env.pipeline).record?.content, 'new');
      await confirmListen(env, rawContentMd5('new'));
    }

    assert.strictEqual(entryOf(env.pipeline).version, 2);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('new'));
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.deepStrictEqual(env.errors, []);
    return received;
  }

  it('CFG-13: overlapping queries keep the newest result when the older resolves first', async () => {
    const received = await runOverlap('a-first');
    assert.deepStrictEqual(received, ['v1', 'new']);
  });

  it('CFG-13: overlapping queries keep the newest result when the newer resolves first', async () => {
    const received = await runOverlap('b-first');
    assert.deepStrictEqual(received, ['v1', 'new']);
  });

  it('CFG-14: runs periodic checks at 5s and full sync at 180s boundaries', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await seedSnapshot(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(env.transport.requests.length, 1);
    assert.deepStrictEqual(activeDelays(env.clock), [
      CONFIG_PERIODIC_CHECK_INTERVAL_MS,
      CONFIG_FULL_SYNC_INTERVAL_MS,
    ]);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS - 1);
    assert.strictEqual(env.transport.requests.length, 1);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);

    await tick(env.clock, 1);
    const periodicIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[periodicIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    env.transport.respond(periodicIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));
    const requestsAfterPeriodic = env.transport.requests.length;

    await tick(env.clock, CONFIG_FULL_SYNC_INTERVAL_MS - env.clock.now - 1);
    assert.strictEqual(env.clock.now, CONFIG_FULL_SYNC_INTERVAL_MS - 1);
    assert.strictEqual(env.transport.requests.length, requestsAfterPeriodic);

    await tick(env.clock, 1);
    assert.strictEqual(env.clock.now, CONFIG_FULL_SYNC_INTERVAL_MS);
    const fullSyncIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.strictEqual(env.transport.requests[fullSyncIndex].message.listen, true);
    assert.deepStrictEqual(env.transport.requests[fullSyncIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    env.transport.respond(fullSyncIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));
    assert.strictEqual(env.errors.length, 1);
    assert(env.errors[0] instanceof NacosConnectionError);
  });

  it('CFG-14: starts sync timers with the first entry and stops them on the last unsubscribe', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.deepStrictEqual(activeDelays(env.clock), [
      CONFIG_PERIODIC_CHECK_INTERVAL_MS,
      CONFIG_FULL_SYNC_INTERVAL_MS,
    ]);

    env.pipeline.unSubscribe('d', 'g');
    await flush();
    await respondPending(env.transport, 'ConfigBatchListenRequest', {
      resultCode: 200,
      changedConfigs: [],
    });
    assert.deepStrictEqual(activeDelays(env.clock), []);
    const requestsAfterUnsubscribe = env.transport.requests.length;
    await tick(env.clock, CONFIG_FULL_SYNC_INTERVAL_MS);
    assert.strictEqual(env.transport.requests.length, requestsAfterUnsubscribe);
    assert.deepStrictEqual([...received], ['v1']);

    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.deepStrictEqual(activeDelays(env.clock), [
      CONFIG_PERIODIC_CHECK_INTERVAL_MS,
      CONFIG_FULL_SYNC_INTERVAL_MS,
    ]);
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'v1' });
    await confirmListen(env, rawContentMd5('v1'));
    assert.deepStrictEqual(received, ['v1', 'v1']);
  });

  it('CFG-59: a failover read error fences an unknown entry from server and snapshot fallback', async () => {
    const snapshot = new MemorySnapshot();
    await snapshot.save('g/d', 'SNAP');
    const originalFailover = snapshot.getFailoverRecord.bind(snapshot);
    let failoverError: Error | null = Object.assign(new Error('EIO: failover unreadable'), {
      name: 'FailoverReadError',
    });
    snapshot.getFailoverRecord = async (key) => {
      if (failoverError && key === 'g/d') throw failoverError;
      return originalFailover(key);
    };
    const env = makePipeline({ snapshot });
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.failoverReadPending, true);
    assert.strictEqual(entry.record, null);
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(env.errors, [failoverError]);
    assert.strictEqual(env.transport.requests.length, 0);
    assert.strictEqual(env.transport.autoRequests.length, 0);

    await internalOf(env.pipeline).periodicCheck();
    await flush();
    assert.strictEqual(entry.failoverReadPending, true);
    assert.strictEqual(env.errors.length, 2);
    assert.strictEqual(env.errors[1], failoverError);
    assert.strictEqual(env.transport.requests.length, 0);

    const ack = await env.transport.push({
      dataId: 'd',
      group: 'g',
      tenant: 'public',
    });
    assert.strictEqual(ack.resultCode, 200);
    await flush();
    await internalOf(env.pipeline).fullSync();
    await flush();
    assert.strictEqual(env.transport.requests.length, 0);

    env.transport.disconnect();
    await flush();
    env.transport.connect();
    await flush();
    assert.strictEqual(entry.failoverReadPending, true);
    assert.strictEqual(env.errors.length, 3);
    assert.strictEqual(env.transport.requests.length, 0);

    snapshot.setFailover('g/d', 'F', 1);
    failoverError = null;
    await internalOf(env.pipeline).periodicCheck();
    await flush();
    assert.deepStrictEqual(received, ['F']);
    assert.strictEqual(entry.failoverReadPending, false);
    assert.strictEqual(entry.usingFailover, true);
    assert.strictEqual(env.transport.requests.length, 0);
    assert.deepStrictEqual(env.errors.slice(3), []);
  });

  it('CFG-59: a failover read error fences pending recovery while preserving the failover value', async () => {
    const snapshot = new MemorySnapshot();
    const env = makePipeline({ snapshot });
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );
    snapshot.setFailover('g/d', 'F', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S', 'F']);
    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.usingFailover, true);

    snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const down = new NacosConnectionError('server down');
    await failPending(env.transport, 'ConfigQueryRequest', down);
    assert.strictEqual(entry.failoverRecoveryPending, true);
    assert.deepStrictEqual(received, ['S', 'F']);
    assert.deepStrictEqual(env.errors, [down]);

    const originalFailover = snapshot.getFailoverRecord.bind(snapshot);
    const readError = Object.assign(new Error('EACCES: failover unreadable'), {
      name: 'FailoverReadError',
    });
    let failRead = true;
    snapshot.getFailoverRecord = async (key) => {
      if (failRead && key === 'g/d') throw readError;
      return originalFailover(key);
    };
    const requestsBefore = env.transport.requests.length;
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.failoverReadPending, true);
    assert.strictEqual(env.transport.requests.length, requestsBefore);
    assert.deepStrictEqual(received, ['S', 'F']);
    assert.deepStrictEqual(env.errors, [down, readError]);

    const ack = await env.transport.push({
      dataId: 'd',
      group: 'g',
      tenant: 'public',
    });
    assert.strictEqual(ack.resultCode, 200);
    await flush();
    await internalOf(env.pipeline).fullSync();
    await flush();
    assert.strictEqual(env.transport.requests.length, requestsBefore);

    failRead = false;
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const recoveryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.respond(recoveryIndex, { resultCode: 200, content: 'S' });
    await flush();
    assert.deepStrictEqual(received, ['S', 'F', 'S']);
    await confirmListen(env, rawContentMd5('S'));
    assert.strictEqual(entry.failoverReadPending, false);
    assert.strictEqual(entry.failoverRecoveryPending, false);
    assert.strictEqual(entry.consistentWithServer, true);
  });

  it('CFG-59: a failover read error does not stop other entries syncing', async () => {
    const snapshot = new MemorySnapshot();
    const originalFailover = snapshot.getFailoverRecord.bind(snapshot);
    const readError = Object.assign(new Error('EIO: failover unreadable'), {
      name: 'FailoverReadError',
    });
    snapshot.getFailoverRecord = async (key) => {
      if (key === 'g/d') throw readError;
      return originalFailover(key);
    };
    const env = makePipeline({ snapshot });
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    env.pipeline.subscribe('other', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(env.errors, [readError]);
    assert.deepStrictEqual(received, []);
    const queries = env.transport.requests.filter(
      (request) => request.type === 'ConfigQueryRequest',
    );
    assert.strictEqual(queries.length, 1);
    assert.deepStrictEqual(queries[0].message, {
      dataId: 'other',
      group: 'g',
      tenant: 'public',
    });
    env.transport.respond(env.transport.requests.indexOf(queries[0]), {
      resultCode: 200,
      content: 'OTHER',
    });
    await flush();
    assert.deepStrictEqual(received, ['OTHER']);
    assert.strictEqual(entryOf(env.pipeline, 'd@@g').failoverReadPending, true);
    assert.strictEqual(entryOf(env.pipeline, 'other@@g').failoverReadPending, false);
  });

  it('CFG-15: failover entries ignore periodic checks, full sync and pushes', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    env.snapshot.setFailover('g/d', 'F', 1);
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.deepStrictEqual(received, ['F']);
    assert.strictEqual(entryOf(env.pipeline).usingFailover, true);
    assert.strictEqual(env.transport.requests.length, 0);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await tick(env.clock, CONFIG_FULL_SYNC_INTERVAL_MS);
    assert.strictEqual(env.transport.requests.length, 0);
    assert.strictEqual(env.transport.autoRequests.length, 0);

    const ack = await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    assert.strictEqual(ack.resultCode, 200);
    await flush();
    assert.strictEqual(env.transport.requests.length, 0);
    assert.deepStrictEqual(received, ['F']);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-16: periodic retries a failed listen and recovers on the next cycle', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await seedSnapshot(
      env,
      (content) => {
        received.push(content);
      },
      'cached',
    );
    const entry = entryOf(env.pipeline);
    const recordBefore = entry.record;
    const versionBefore = entry.version;
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.strictEqual(env.errors.length, 1);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const listenError = new NacosConnectionError('listen failed');
    await failPending(env.transport, 'ConfigBatchListenRequest', listenError);
    assert.strictEqual(entry.record, recordBefore);
    assert.strictEqual(entry.version, versionBefore);
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.strictEqual(env.errors.length, 1);
    assert(
      env.warnings.some((message) => message.includes('batch listen failed')),
      'expected a batch listen warning',
    );

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const retryIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[retryIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('cached') },
    ]);
    env.transport.respond(retryIndex, {
      resultCode: 200,
      changedConfigs: [{ dataId: 'd', group: 'g', tenant: 'public' }],
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 200,
      content: 'fresh',
    });
    assert.deepStrictEqual(received, ['cached', 'fresh']);
    assert.strictEqual(entry.consistentWithServer, true);
    const rebuiltIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[rebuiltIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('fresh') },
    ]);
    env.transport.respond(rebuiltIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entry.listenMd5, rawContentMd5('fresh'));
    assert.strictEqual(env.errors.length, 1);
  });

  it('CFG-63: snapshot seed matching the server becomes consistent without duplicate delivery', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await seedSnapshot(
      env,
      (content) => {
        received.push(content);
      },
      'cached',
    );
    assert.deepStrictEqual(received, ['cached']);
    assert.strictEqual(env.transport.requests.length, 1);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('cached') },
    ]);
    env.transport.respond(listenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.deepStrictEqual(received, ['cached']);
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('cached'));
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigQueryRequest').length, 0);
    assert.strictEqual(env.transport.requests.length, 2);
    assert.strictEqual(env.errors.length, 1);
  });

  it('CFG-63: reconnect reconciles a snapshot seed and delivers fresh content', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await seedSnapshot(
      env,
      (content) => {
        received.push(content);
      },
      'cached',
    );
    assert.deepStrictEqual(received, ['cached']);
    assert.strictEqual(env.transport.requests.length, 1);

    env.transport.disconnect();
    await flush();
    env.transport.connect();
    await flush();
    const listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('cached') },
    ]);
    env.transport.respond(listenIndex, {
      resultCode: 200,
      changedConfigs: [{ dataId: 'd', group: 'g', tenant: 'public' }],
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 200,
      content: 'fresh',
    });
    assert.deepStrictEqual(received, ['cached', 'fresh']);
    await confirmListen(env, rawContentMd5('fresh'));
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('fresh'));
  });

  it('CFG-64: periodic sync queries an unknown entry directly and delivers', async () => {
    const env = makePipeline();
    const connectionError = new NacosConnectionError('down');
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    await failPending(env.transport, 'ConfigQueryRequest', connectionError);
    assert.deepStrictEqual(received, []);
    assert.strictEqual(entryOf(env.pipeline).record, null);
    assert.deepStrictEqual(env.errors, [connectionError]);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.respond(queryIndex, { resultCode: 200, content: 'v1' });
    await flush();
    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    await confirmListen(env, rawContentMd5('v1'));
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));
  });

  it('CFG-64: reconnect queries an unknown entry directly and delivers', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    await failPending(env.transport, 'ConfigQueryRequest', new NacosConnectionError('down'));
    assert.strictEqual(entryOf(env.pipeline).record, null);

    env.transport.disconnect();
    await flush();
    env.transport.connect();
    await flush();
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'v1' });
    assert.deepStrictEqual(received, ['v1']);
    await confirmListen(env, rawContentMd5('v1'));
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));
  });

  it('CFG-33: disconnect marks entries inconsistent and reconnect reconciles changes', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v1'));

    env.transport.disconnect();
    await flush();
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, false);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, null);

    env.transport.connect();
    await flush();
    const listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    env.transport.respond(listenIndex, {
      resultCode: 200,
      changedConfigs: [{ dataId: 'd', group: 'g', tenant: 'public' }],
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'v2' });
    assert.deepStrictEqual(received, ['v1', 'v2']);
    const rebuiltIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[rebuiltIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v2') },
    ]);
    env.transport.respond(rebuiltIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5('v2'));
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-20: failover appears on periodic check and recovery restores server content', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );

    env.snapshot.setFailover('g/d', 'F', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S', 'F']);
    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.usingFailover, true);
    assert.strictEqual(entry.failoverMtime, 1);
    assert.strictEqual(entry.record?.content, 'F');
    assert.strictEqual(entry.record?.source, 'failover');
    assert.strictEqual(entry.version, 2);
    assert.strictEqual(env.transport.requests.length, 2);

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'S' });
    assert.deepStrictEqual(received, ['S', 'F', 'S']);
    await confirmListen(env, rawContentMd5('S'));
    assert.strictEqual(entry.usingFailover, false);
    assert.strictEqual(entry.failoverMtime, null);
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('S'));
    assert.strictEqual(entry.version, 3);
  });

  it('CFG-21: failover content changes follow version bumps and recovery returns to the server', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    const filterSources: Array<string | undefined> = [];
    env.pipeline.addConfigFilter({
      name: 'capture-source',
      order: 1,
      onResponse: (ctx: ConfigFilterContext) => {
        filterSources.push(ctx.source);
      },
    });
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );

    env.snapshot.setFailover('g/d', 'F1', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S', 'F1']);
    assert.strictEqual(entryOf(env.pipeline).version, 2);

    env.snapshot.setFailover('g/d', 'F2', 2);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S', 'F1', 'F2']);
    assert.strictEqual(entryOf(env.pipeline).version, 3);
    assert.strictEqual(entryOf(env.pipeline).failoverMtime, 2);
    assert.deepStrictEqual(filterSources, ['server', 'failover', 'failover']);

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'S' });
    assert.deepStrictEqual(received, ['S', 'F1', 'F2', 'S']);
    await confirmListen(env, rawContentMd5('S'));
    assert.deepStrictEqual(filterSources, ['server', 'failover', 'failover', 'server']);
    assert.strictEqual(entryOf(env.pipeline).usingFailover, false);
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.strictEqual(entryOf(env.pipeline).version, 4);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-59 / ENC-08: failover key-file changes retry delivery without touching the content file', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    env.pipeline.addConfigFilter({
      name: 'failover-key-gate',
      order: 1,
      onResponse: (ctx) => {
        if (ctx.source !== 'failover') return;
        if (!ctx.encryptedDataKey) {
          const failure = new Error('failover encryptedDataKey is missing');
          (failure as Error & { retryable?: boolean }).retryable = false;
          throw failure;
        }
        ctx.content = `${ctx.content}:${ctx.encryptedDataKey}`;
      },
    });
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );

    env.snapshot.setFailover('g/d', 'F-cipher', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.usingFailover, true);
    assert.strictEqual(entry.failoverMtime, 1);
    assert.strictEqual(entry.record?.content, 'F-cipher');
    assert.strictEqual(entry.record?.encryptedDataKey, undefined);
    assert.strictEqual(entry.version, 2);
    assert.strictEqual(entry.nonRetryableVersion, 2);
    assert.deepStrictEqual(received, ['S']);
    assert.strictEqual(
      (env.errors[env.errors.length - 1] as { retryable?: boolean }).retryable,
      false,
    );

    env.snapshot.setFailoverDataKey('g/d', 'EDK-1', 10);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.failoverMtime, 1);
    assert.strictEqual(entry.record?.content, 'F-cipher');
    assert.strictEqual(entry.record?.encryptedDataKey, 'EDK-1');
    assert.strictEqual(entry.version, 3);
    assert.strictEqual(entry.nonRetryableVersion, null);
    assert.deepStrictEqual(received, ['S', 'F-cipher:EDK-1']);

    env.snapshot.setFailoverDataKey('g/d', 'EDK-2', 11);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.failoverMtime, 1);
    assert.strictEqual(entry.record?.encryptedDataKey, 'EDK-2');
    assert.strictEqual(entry.version, 4);
    assert.deepStrictEqual(received, ['S', 'F-cipher:EDK-1', 'F-cipher:EDK-2']);

    env.snapshot.removeFailoverDataKey('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.failoverMtime, 1);
    assert.strictEqual(entry.record?.encryptedDataKey, undefined);
    assert.strictEqual(entry.version, 5);
    assert.strictEqual(entry.nonRetryableVersion, 5);
    assert.deepStrictEqual(received, ['S', 'F-cipher:EDK-1', 'F-cipher:EDK-2']);
    assert.strictEqual(
      (env.errors[env.errors.length - 1] as { retryable?: boolean }).retryable,
      false,
    );

    env.snapshot.setFailoverDataKey('g/d', 'EDK-3', 12);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.failoverMtime, 1);
    assert.strictEqual(entry.record?.encryptedDataKey, 'EDK-3');
    assert.strictEqual(entry.version, 6);
    assert.deepStrictEqual(received, ['S', 'F-cipher:EDK-1', 'F-cipher:EDK-2', 'F-cipher:EDK-3']);
  });

  it('CFG-22: failover with the same md5 as the server causes no duplicate callback', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    let filterCalls = 0;
    env.pipeline.addConfigFilter({
      name: 'count',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );
    assert.strictEqual(filterCalls, 1);

    env.snapshot.setFailover('g/d', 'S', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S']);
    assert.strictEqual(filterCalls, 1);
    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.usingFailover, true);
    assert.strictEqual(entry.record?.source, 'failover');
    assert.strictEqual(entry.record?.md5, rawContentMd5('S'));
    assert.strictEqual(entry.version, 2);

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'S' });
    await confirmListen(env, rawContentMd5('S'));
    assert.deepStrictEqual(received, ['S']);
    assert.strictEqual(filterCalls, 1);
    assert.strictEqual(entry.usingFailover, false);
    assert.strictEqual(entry.failoverMtime, null);
    assert.strictEqual(entry.record?.source, 'server');
    assert.strictEqual(entry.version, 3);
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('S'));

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S']);
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-23: a removed failover keeps serving F while the server is down and recovers later', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );

    env.snapshot.setFailover('g/d', 'F', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S', 'F']);
    assert.strictEqual(entryOf(env.pipeline).usingFailover, true);

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const down = new NacosConnectionError('server down');
    await failPending(env.transport, 'ConfigQueryRequest', down);
    const entry = entryOf(env.pipeline);
    assert.deepStrictEqual(received, ['S', 'F']);
    assert.strictEqual(entry.record?.content, 'F');
    assert.strictEqual(entry.record?.md5, rawContentMd5('F'));
    assert.strictEqual(entry.usingFailover, false);
    assert.strictEqual(entry.failoverRecoveryPending, true);
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.deepStrictEqual(env.errors, [down]);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    const recoveryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    assert.deepStrictEqual(env.transport.requests[recoveryIndex].message, {
      dataId: 'd',
      group: 'g',
      tenant: 'public',
    });
    env.transport.respond(recoveryIndex, { resultCode: 200, content: 'S' });
    await flush();
    assert.deepStrictEqual(received, ['S', 'F', 'S']);
    await confirmListen(env, rawContentMd5('S'));
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.usingFailover, false);
    assert.strictEqual(entry.failoverRecoveryPending, false);
    assert.strictEqual(entry.listenMd5, rawContentMd5('S'));
    assert.deepStrictEqual(env.errors, [down]);
  });

  it('CFG-22 / CFG-23 / CFG-59: failover removal keeps recovery pending until a direct query updates source, key and delivery', async () => {
    const env = makePipeline();
    const sources: Array<{
      source?: string;
      content: string;
      encryptedDataKey?: string;
    }> = [];
    env.pipeline.addConfigFilter({
      name: 'recover-stub',
      order: 1,
      onResponse: (ctx) => {
        sources.push({
          source: ctx.source,
          content: ctx.content,
          encryptedDataKey: ctx.encryptedDataKey,
        });
        if (ctx.source === 'failover') {
          const failure = new Error('failover has no data key');
          (failure as Error & { retryable?: boolean }).retryable = false;
          throw failure;
        }
      },
    });

    const delivered: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      delivered.push(content);
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 200,
      content: 'A',
      encryptedDataKey: 'EDK-A',
    });
    await confirmListen(env, rawContentMd5('A'));
    const entry = entryOf(env.pipeline);
    assert.deepStrictEqual(delivered, ['A']);
    assert.strictEqual(entry.record?.source, 'server');
    assert.strictEqual(entry.record?.encryptedDataKey, 'EDK-A');
    assert.deepStrictEqual(env.snapshot.records.get('g/d'), {
      content: 'A',
      encryptedDataKey: 'EDK-A',
    });

    env.snapshot.setFailover('g/d', 'A', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.usingFailover, true);
    assert.strictEqual(entry.record?.source, 'failover');
    assert.strictEqual(entry.record?.encryptedDataKey, undefined);
    assert.deepStrictEqual(delivered, ['A']);

    const waiting: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      waiting.push(content);
    });
    await flush();
    assert.deepStrictEqual(waiting, []);
    assert.strictEqual(entry.nonRetryableVersion, entry.version);
    assert(env.errors.length >= 1);
    assert.strictEqual(
      (env.errors[env.errors.length - 1] as { retryable?: boolean }).retryable,
      false,
    );

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.usingFailover, false);
    assert.strictEqual(entry.failoverRecoveryPending, true);
    await failPending(env.transport, 'ConfigQueryRequest', new NacosConnectionError('server down'));
    assert.strictEqual(entry.failoverRecoveryPending, true);
    assert.strictEqual(entry.record?.source, 'failover');
    assert.strictEqual(entry.record?.content, 'A');
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.deepStrictEqual(delivered, ['A']);
    assert.deepStrictEqual(waiting, []);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);

    env.transport.disconnect();
    await flush();
    env.transport.connect();
    await flush();
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    assert.deepStrictEqual(pendingMessages(env.transport, 'ConfigQueryRequest'), [
      { dataId: 'd', group: 'g', tenant: 'public' },
    ]);
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 200,
      content: 'A',
      encryptedDataKey: 'EDK-A',
    });
    await flush();

    assert.strictEqual(entry.failoverRecoveryPending, false);
    assert.strictEqual(entry.record?.source, 'server');
    assert.strictEqual(entry.record?.content, 'A');
    assert.strictEqual(entry.record?.encryptedDataKey, 'EDK-A');
    assert.deepStrictEqual(delivered, ['A']);
    assert.deepStrictEqual(waiting, ['A']);
    assert.strictEqual(env.snapshot.snapshots.get('g/d'), 'A');
    assert.deepStrictEqual(env.snapshot.records.get('g/d'), {
      content: 'A',
      encryptedDataKey: 'EDK-A',
    });
    await confirmListen(env, rawContentMd5('A'));
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('A'));
    const failoverFilter = sources.find((item) => item.source === 'failover');
    assert.deepStrictEqual(failoverFilter, {
      source: 'failover',
      content: 'A',
      encryptedDataKey: undefined,
    });
    assert.deepStrictEqual(sources[sources.length - 1], {
      source: 'server',
      content: 'A',
      encryptedDataKey: 'EDK-A',
    });

    env.snapshot.setFailover('g/d', 'A', 2);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.usingFailover, true);
    assert.deepStrictEqual(delivered, ['A']);
    assert.deepStrictEqual(waiting, ['A']);

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(entry.failoverRecoveryPending, true);
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 500,
      errorCode: 300,
      message: 'not exist',
    });
    await flush();

    assert.deepStrictEqual(delivered, ['A', null]);
    assert.deepStrictEqual(waiting, ['A', null]);
    assert.deepStrictEqual(entry.record, { content: null, md5: '', source: 'server' });
    assert.strictEqual(entry.failoverRecoveryPending, false);
    assert.strictEqual(env.snapshot.snapshots.has('g/d'), false);
    assert.strictEqual(env.snapshot.records.has('g/d'), false);
    await confirmListen(env, '');
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, '');
  });

  it('CFG-24: a server deletion discovered after failover ends delivers null', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );

    env.snapshot.setFailover('g/d', 'F', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.deepStrictEqual(received, ['S', 'F']);

    env.snapshot.removeFailover('g/d');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 500,
      errorCode: 300,
      message: 'not exist',
    });
    assert.deepStrictEqual(received, ['S', 'F', null]);
    const entry = entryOf(env.pipeline);
    assert.deepStrictEqual(entry.record, { content: null, md5: '', source: 'server' });
    assert.strictEqual(entry.consistentWithServer, true);
    await confirmListen(env, '');
    assert.strictEqual(entry.listenMd5, '');
    assert.strictEqual(entry.consistentWithServer, true);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-18: empty content and a missing config are delivered as distinct transitions', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: '' });
    assert.deepStrictEqual(received, ['']);
    let listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('') },
    ]);
    assert.notStrictEqual(rawContentMd5(''), '');
    env.transport.respond(listenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5(''));

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 500,
      errorCode: 300,
      message: 'not exist',
    });
    assert.deepStrictEqual(received, ['', null]);
    listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: '' },
    ]);
    env.transport.respond(listenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).listenMd5, '');

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: '' });
    assert.deepStrictEqual(received, ['', null, '']);
    listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[listenIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('') },
    ]);
    env.transport.respond(listenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entryOf(env.pipeline).listenMd5, rawContentMd5(''));
    assert.strictEqual(entryOf(env.pipeline).record?.content, '');
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-28: failover appearing while a filter is pending delivers F and drops the late result', async () => {
    const env = makePipeline();
    const filterCalls: Array<{
      content: string;
      source?: string;
      signal: AbortSignal;
      pending?: Deferred;
    }> = [];
    env.pipeline.addConfigFilter({
      name: 'gate',
      order: 1,
      onResponse: (ctx: ConfigFilterContext) => {
        const call: {
          content: string;
          source?: string;
          signal: AbortSignal;
          pending?: Deferred;
        } = { content: ctx.content, source: ctx.source, signal: ctx.signal };
        filterCalls.push(call);
        if (ctx.content === 'S') {
          call.pending = deferred();
          return call.pending.promise;
        }
        return undefined;
      },
    });
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'S' });
    await confirmListen(env, rawContentMd5('S'));
    assert.strictEqual(filterCalls.length, 1);
    assert.strictEqual(filterCalls[0].content, 'S');
    assert.strictEqual(filterCalls[0].source, 'server');
    assert.strictEqual(filterCalls[0].signal.aborted, false);
    assert.deepStrictEqual(received, []);

    env.snapshot.setFailover('g/d', 'F', 1);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(filterCalls.length, 2);
    assert.strictEqual(filterCalls[1].content, 'F');
    assert.strictEqual(filterCalls[1].source, 'failover');
    assert.strictEqual(filterCalls[0].signal.aborted, true);
    assert.deepStrictEqual(received, ['F']);
    assert.strictEqual(entryOf(env.pipeline).usingFailover, true);

    const oldCall = filterCalls[0];
    assert(oldCall.pending, 'expected the server filter to be pending');
    oldCall.content = 'stale-server';
    oldCall.pending.resolve();
    await flush();
    assert.deepStrictEqual(received, ['F']);
    assert.strictEqual(filterCalls.length, 2);
    assert.strictEqual(entryOf(env.pipeline).record?.content, 'F');
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-39: failover appearing before a failed listener retry delivers F', async () => {
    const env = makePipeline();
    const rejection = new Error('listener failed');
    const calls: Array<string | null> = [];
    const delivered: Array<string | null> = [];
    const listener = (content: string | null) => {
      calls.push(content);
      if (calls.length === 1) return Promise.reject(rejection);
      delivered.push(content);
      return undefined;
    };
    await subscribeAndConfirm(env, listener, 'S');
    assert.deepStrictEqual(calls, ['S']);
    assert.deepStrictEqual(delivered, []);
    assert.deepStrictEqual(env.errors, [rejection]);
    assert.strictEqual(entryOf(env.pipeline).retryTimer !== null, true);
    assert.deepStrictEqual(activeDelays(env.clock), [
      1000,
      CONFIG_PERIODIC_CHECK_INTERVAL_MS,
      CONFIG_FULL_SYNC_INTERVAL_MS,
    ]);

    env.snapshot.setFailover('g/d', 'F', 1);
    await internalOf(env.pipeline).periodicCheck();
    await flush();
    assert.deepStrictEqual(calls, ['S', 'F']);
    assert.deepStrictEqual(delivered, ['F']);
    assert.strictEqual(entryOf(env.pipeline).usingFailover, true);
    assert.strictEqual(entryOf(env.pipeline).retryTimer, null);
    assert.deepStrictEqual(activeDelays(env.clock), [
      CONFIG_PERIODIC_CHECK_INTERVAL_MS,
      CONFIG_FULL_SYNC_INTERVAL_MS,
    ]);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS - 1);
    assert.deepStrictEqual(calls, ['S', 'F']);
    assert.deepStrictEqual(delivered, ['F']);
    assert.deepStrictEqual(env.errors, [rejection]);
  });

  it('CFG-17: listen contexts use raw md5 for empty and missing content and skip removed failover md5', async () => {
    const env = makePipeline();
    const empty: Array<string | null> = [];
    env.pipeline.subscribe('empty', 'g', (content) => {
      empty.push(content);
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: '' });
    await confirmListen(env, rawContentMd5(''), 'empty', 'g');
    assert.deepStrictEqual(empty, ['']);
    assert.notStrictEqual(rawContentMd5(''), '');

    const missing: Array<string | null> = [];
    env.pipeline.subscribe('missing', 'g', (content) => {
      missing.push(content);
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', {
      resultCode: 500,
      errorCode: 300,
      message: 'not exist',
    });
    await confirmListen(env, '', 'missing', 'g');
    assert.deepStrictEqual(missing, [null]);

    const failover: Array<string | null> = [];
    env.snapshot.setFailover('g/fail', 'F', 1);
    env.pipeline.subscribe('fail', 'g', (content) => {
      failover.push(content);
    });
    await flush();
    assert.deepStrictEqual(failover, ['F']);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigQueryRequest').length, 0);
    env.snapshot.removeFailover('g/fail');
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await failPending(env.transport, 'ConfigQueryRequest', new NacosConnectionError('server down'));
    assert.strictEqual(entryOf(env.pipeline, 'fail@@g').failoverRecoveryPending, true);
    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'S' });
    await confirmListen(env, rawContentMd5('S'), 'fail', 'g');
    assert.strictEqual(entryOf(env.pipeline, 'fail@@g').listenMd5, rawContentMd5('S'));
    assert.strictEqual(entryOf(env.pipeline, 'empty@@g').listenMd5, rawContentMd5(''));
    assert.strictEqual(entryOf(env.pipeline, 'missing@@g').listenMd5, '');
  });

  it('CFG-55: close removes push and connection listeners and stops sync timers', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    assert.strictEqual(env.proxy.listenerCount('configChanged'), 1);

    env.pipeline.close();
    await flush();
    assert.strictEqual(env.proxy.listenerCount('configChanged'), 0);
    assert.deepStrictEqual(activeDelays(env.clock), []);
    const requestsAfterClose = env.transport.requests.length;

    const ack = await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    assert.strictEqual(ack.resultCode, 200);
    await flush();
    env.transport.disconnect();
    env.transport.connect();
    await tick(env.clock, CONFIG_FULL_SYNC_INTERVAL_MS);
    assert.strictEqual(env.transport.requests.length, requestsAfterClose);
    assert.deepStrictEqual(received, ['v1']);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-12: periodic batch listen carries only entries that need reconciliation', async () => {
    const env = makePipeline();
    const consistentReceived: Array<string | null> = [];
    const staleReceived: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        consistentReceived.push(content);
      },
      'v1',
    );
    await seedSnapshot(
      env,
      (content) => {
        staleReceived.push(content);
      },
      'stale',
      'd2',
      'g',
    );
    const consistentEntry = entryOf(env.pipeline, 'd@@g');
    const staleEntry = entryOf(env.pipeline, 'd2@@g');
    assert.strictEqual(consistentEntry.consistentWithServer, true);
    assert.strictEqual(staleEntry.consistentWithServer, false);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const listens = pendingRequests(env.transport, 'ConfigBatchListenRequest');
    assert.strictEqual(listens.length, 1);
    assert.deepStrictEqual(listens[0].message.configListenContexts, [
      { dataId: 'd2', group: 'g', tenant: 'public', md5: rawContentMd5('stale') },
    ]);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigQueryRequest').length, 0);
    env.transport.respond(pendingIndex(env.transport, 'ConfigBatchListenRequest'), {
      resultCode: 200,
      changedConfigs: [],
    });
    await flush();
    assert.strictEqual(staleEntry.consistentWithServer, true);
    assert.strictEqual(staleEntry.listenMd5, rawContentMd5('stale'));
    assert.deepStrictEqual(consistentReceived, ['v1']);
    assert.deepStrictEqual(staleReceived, ['stale']);
    assert.strictEqual(env.transport.requests.length, 4);
    assert.deepStrictEqual(env.errors.length, 1);
    assert.deepStrictEqual(pendingMessages(env.transport, 'ConfigQueryRequest'), []);
  });

  it('CFG-13: an older query with a pending snapshot save cannot commit after a newer query fails', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('v1'));

    let saveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const gate = deferred();
    const originalSave = env.snapshot.saveSnapshotRecord.bind(env.snapshot);
    let gateArmed = true;
    env.snapshot.saveSnapshotRecord = async (key, record) => {
      if (gateArmed) {
        gateArmed = false;
        saveStarted();
        await gate.promise;
      }
      await originalSave(key, record);
    };

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const olderIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.respond(olderIndex, { resultCode: 200, content: 'older' });
    await started;

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const newerIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    assert.notStrictEqual(newerIndex, olderIndex);
    const failure = new NacosConnectionError('newer query failed');
    env.transport.fail(newerIndex, failure);
    await flush();
    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entry.version, 1);

    gate.resolve();
    await flush();

    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entry.version, 1);
    assert.strictEqual(entry.record?.content, 'v1');
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, rawContentMd5('v1'));
    assert.strictEqual(env.snapshot.snapshots.get('g/d'), 'v1');
    assert.deepStrictEqual(env.snapshot.records.get('g/d'), { content: 'v1' });
    assert.deepStrictEqual(await env.snapshot.getSnapshotRecord('g/d'), { content: 'v1' });
    const offline = makePipeline({ snapshot: env.snapshot });
    offline.transport.autoRespond = () => {
      throw new NacosConnectionError('offline');
    };
    assert.strictEqual(await offline.pipeline.getConfig('d', 'g'), 'v1');
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    assert.deepStrictEqual(env.errors, [failure]);
  });

  it('CFG-13: a stale pending snapshot save rolls back before and after the newer response', async () => {
    for (const newerRespondsBeforeRelease of [false, true]) {
      const env = makePipeline();
      const received: Array<string | null> = [];
      await subscribeAndConfirm(
        env,
        (content) => {
          received.push(content);
        },
        'v1',
      );
      const entry = entryOf(env.pipeline);

      let saveStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        saveStarted = resolve;
      });
      const gate = deferred();
      const originalSave = env.snapshot.saveSnapshotRecord.bind(env.snapshot);
      let gateArmed = true;
      env.snapshot.saveSnapshotRecord = async (key, record) => {
        if (gateArmed) {
          gateArmed = false;
          saveStarted();
          await gate.promise;
        }
        await originalSave(key, record);
      };

      await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
      await flush();
      const olderIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
      env.transport.respond(olderIndex, { resultCode: 200, content: 'older' });
      await started;

      await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
      await flush();
      const newerIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
      assert.notStrictEqual(newerIndex, olderIndex);
      if (newerRespondsBeforeRelease) {
        env.transport.respond(newerIndex, { resultCode: 200, content: 'new' });
        await flush();
      }

      gate.resolve();
      await flush();
      if (!newerRespondsBeforeRelease) {
        assert.deepStrictEqual(received, ['v1']);
        assert.strictEqual(entry.version, 1);
        assert.strictEqual(entry.record?.content, 'v1');
        assert.strictEqual(env.snapshot.snapshots.get('g/d'), 'v1');
        assert.deepStrictEqual(env.snapshot.records.get('g/d'), { content: 'v1' });
        env.transport.respond(newerIndex, { resultCode: 200, content: 'new' });
        await flush();
      }

      assert.deepStrictEqual(received, ['v1', 'new']);
      assert.strictEqual(entry.version, 2);
      assert.strictEqual(entry.record?.content, 'new');
      assert.strictEqual(env.snapshot.snapshots.get('g/d'), 'new');
      assert.deepStrictEqual(env.snapshot.records.get('g/d'), { content: 'new' });
      await confirmListen(env, rawContentMd5('new'));
      assert.deepStrictEqual(env.errors, []);
    }
  });

  it('CFG-16: fullSync listen failure marks consistent entries inconsistent and periodic retry recovers', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    const entry = entryOf(env.pipeline);
    const versionBefore = entry.version;
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('v1'));

    const syncPromise = internalOf(env.pipeline).fullSync();
    await flush();
    const listenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.strictEqual(env.transport.requests[listenIndex].message.listen, true);
    env.transport.fail(listenIndex, new NacosConnectionError('listen failed'));
    await syncPromise;
    await flush();

    assert.strictEqual(entry.record?.md5, rawContentMd5('v1'));
    assert.strictEqual(entry.version, versionBefore);
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert(
      env.warnings.some((message) => message.includes('batch listen failed')),
      'expected a batch listen warning',
    );
    assert.deepStrictEqual(env.errors, []);

    await tick(env.clock, CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    const retryIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.deepStrictEqual(env.transport.requests[retryIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    env.transport.respond(retryIndex, { resultCode: 200, changedConfigs: [] });
    await flush();

    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('v1'));
    assert.deepStrictEqual(received, ['v1']);
    assert.deepStrictEqual(env.errors, []);
  });

  async function runUnlistenDuringPendingSync(failListen: boolean): Promise<void> {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );

    const syncPromise = internalOf(env.pipeline).fullSync();
    await flush();
    assert.strictEqual(env.transport.requests.length, 3);
    const syncIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.strictEqual(syncIndex, 2);
    assert.strictEqual(env.transport.requests[syncIndex].message.listen, true);

    env.pipeline.unSubscribe('d', 'g');
    await flush();
    // The un-listen request must wait for the pending sync batch listen.
    assert.strictEqual(env.transport.requests.length, 3);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 1);

    if (failListen) {
      env.transport.fail(syncIndex, new NacosConnectionError('listen failed'));
    } else {
      env.transport.respond(syncIndex, { resultCode: 200, changedConfigs: [] });
    }
    await syncPromise;
    await flush();

    assert.strictEqual(env.transport.requests.length, 4);
    const unlisten = env.transport.requests[3];
    assert.strictEqual(unlisten.type, 'ConfigBatchListenRequest');
    assert.strictEqual(unlisten.message.listen, false);
    assert.deepStrictEqual(unlisten.message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    assert.strictEqual(internalOf(env.pipeline)._entries.size, 0);

    env.transport.respond(3, { resultCode: 200, changedConfigs: [] });
    await flush();

    const listenRequests = env.transport.requests.filter(
      (request) => request.type === 'ConfigBatchListenRequest',
    );
    assert.deepStrictEqual(
      listenRequests.map((request) => request.message.listen),
      [true, true, false],
      'server final state must be unlistened without overlapping listen requests',
    );
    assert.deepStrictEqual(received, ['v1']);
    assert.deepStrictEqual(env.errors, []);
    assert.strictEqual(
      env.warnings.some((message) => message.includes('batch listen failed')),
      failListen,
    );
  }

  it('CFG-53: un-listen waits for a pending full-sync batch listen when it succeeds', async () => {
    await runUnlistenDuringPendingSync(false);
  });

  it('CFG-53: un-listen waits for a pending full-sync batch listen when it fails', async () => {
    await runUnlistenDuringPendingSync(true);
  });

  it('CFG-53: disconnect and reconnect while a batch listen is pending discard the stale response', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    const entry = entryOf(env.pipeline);
    const syncPromise = internalOf(env.pipeline).fullSync();
    await flush();
    const staleIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    assert.strictEqual(staleIndex, 2);
    assert.strictEqual(env.transport.requests[staleIndex].message.listen, true);

    env.transport.disconnect();
    await flush();
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    env.transport.connect();
    await flush();
    assert.strictEqual(env.transport.requests.length, 3);

    env.transport.respond(staleIndex, { resultCode: 200, changedConfigs: [] });
    await syncPromise;
    await flush();

    assert.strictEqual(env.transport.requests.length, 4);
    const freshIndex = env.transport.requests.findIndex(
      (request) => !request.settled && request.type === 'ConfigBatchListenRequest',
    );
    assert(freshIndex >= 0, 'expected reconnect to send a fresh batch listen');
    assert.strictEqual(env.transport.requests[freshIndex].message.listen, true);
    assert.deepStrictEqual(env.transport.requests[freshIndex].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v1') },
    ]);
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);

    env.transport.respond(freshIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, rawContentMd5('v1'));
    assert.deepStrictEqual(received, ['v1']);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-20: overlapping periodic checks commit one failover transition once', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    let filterCalls = 0;
    env.pipeline.addConfigFilter({
      name: 'count',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'S',
    );
    const entry = entryOf(env.pipeline);
    const versionBefore = entry.version;
    assert.strictEqual(filterCalls, 1);

    env.snapshot.setFailover('g/d', 'F', 7);
    await Promise.all([
      internalOf(env.pipeline).periodicCheck(),
      internalOf(env.pipeline).periodicCheck(),
    ]);
    await flush();

    assert.deepStrictEqual(received, ['S', 'F']);
    assert.strictEqual(entry.version, versionBefore + 1);
    assert.strictEqual(filterCalls, 2);
    assert.strictEqual(entry.usingFailover, true);
    assert.strictEqual(entry.failoverMtime, 7);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-70: a stale listen ack cannot restore consistency after a newer query failure', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    await respondPending(env.transport, 'ConfigQueryRequest', { resultCode: 200, content: 'v1' });
    const staleListenIndex = pendingIndex(env.transport, 'ConfigBatchListenRequest');
    const entry = entryOf(env.pipeline);
    assert.strictEqual(entry.consistentWithServer, true);
    assert.strictEqual(entry.listenMd5, null);

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const failure = new NacosConnectionError('newer query failed');
    await failPending(env.transport, 'ConfigQueryRequest', failure);
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.deepStrictEqual(env.errors, [failure]);

    env.transport.respond(staleListenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();

    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entry.version, 1);
    assert.strictEqual(entry.record?.content, 'v1');
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigQueryRequest').length, 0);
    assert.deepStrictEqual(env.errors, [failure]);
  });

  it('CFG-71: a query started before disconnect cannot commit after disconnect', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    await subscribeAndConfirm(
      env,
      (content) => {
        received.push(content);
      },
      'v1',
    );
    const entry = entryOf(env.pipeline);

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.disconnect();
    await flush();
    env.transport.respond(queryIndex, { resultCode: 200, content: 'v2' });
    await flush();

    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(entry.version, 1);
    assert.strictEqual(entry.record?.content, 'v1');
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-71: a pending snapshot save or delete from before disconnect rolls back on disconnect', async () => {
    for (const mode of ['save', 'delete'] as const) {
      const env = makePipeline();
      const received: Array<string | null> = [];
      await subscribeAndConfirm(
        env,
        (content) => {
          received.push(content);
        },
        'v1',
      );
      const entry = entryOf(env.pipeline);

      let ioStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        ioStarted = resolve;
      });
      const gate = deferred();
      let gateArmed = true;
      if (mode === 'save') {
        const originalSave = env.snapshot.saveSnapshotRecord.bind(env.snapshot);
        env.snapshot.saveSnapshotRecord = async (key, record) => {
          if (gateArmed) {
            gateArmed = false;
            ioStarted();
            await gate.promise;
          }
          await originalSave(key, record);
        };
      } else {
        const originalDelete = env.snapshot.delete.bind(env.snapshot);
        env.snapshot.delete = async (key) => {
          if (gateArmed) {
            gateArmed = false;
            ioStarted();
            await gate.promise;
          }
          await originalDelete(key);
        };
      }

      await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
      await flush();
      const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
      env.transport.respond(
        queryIndex,
        mode === 'save'
          ? { resultCode: 200, content: 'stale' }
          : { resultCode: 500, errorCode: 300, message: 'not exist' },
      );
      await started;
      env.transport.disconnect();
      await flush();
      gate.resolve();
      await flush();

      assert.deepStrictEqual(received, ['v1'], `${mode}: listener keeps the committed value`);
      assert.strictEqual(entry.version, 1, `${mode}: memory commit must be dropped`);
      assert.strictEqual(entry.record?.content, 'v1', `${mode}: memory record unchanged`);
      assert.strictEqual(entry.consistentWithServer, false);
      assert.strictEqual(entry.listenMd5, null);
      assert.strictEqual(env.snapshot.snapshots.get('g/d'), 'v1', `${mode}: raw file restored`);
      assert.deepStrictEqual(env.snapshot.records.get('g/d'), { content: 'v1' });
      assert.deepStrictEqual(await env.snapshot.getSnapshotRecord('g/d'), { content: 'v1' });
      const offline = makePipeline({ snapshot: env.snapshot });
      offline.transport.autoRespond = () => {
        throw new NacosConnectionError('offline');
      };
      assert.strictEqual(await offline.pipeline.getConfig('d', 'g'), 'v1');
      assert.deepStrictEqual(env.errors, []);
    }
  });

  it('CFG-71: a seed query started before disconnect cannot commit after disconnect', async () => {
    const env = makePipeline();
    const received: Array<string | null> = [];
    env.pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.disconnect();
    await flush();
    env.transport.respond(queryIndex, { resultCode: 200, content: 'v1' });
    await flush();

    const entry = entryOf(env.pipeline);
    assert.deepStrictEqual(received, []);
    assert.strictEqual(entry.version, 0);
    assert.strictEqual(entry.record, null);
    assert.strictEqual(entry.consistentWithServer, false);
    assert.strictEqual(entry.listenMd5, null);
    assert.strictEqual(pendingIndexes(env.transport, 'ConfigBatchListenRequest').length, 0);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-71: a query failure from before disconnect is not reported', async () => {
    const env = makePipeline();
    await subscribeAndConfirm(
      env,
      () => {
        /* seed only */
      },
      'v1',
    );
    const entry = entryOf(env.pipeline);

    await env.transport.push({ dataId: 'd', group: 'g', tenant: 'public' });
    await flush();
    const queryIndex = pendingIndex(env.transport, 'ConfigQueryRequest');
    env.transport.disconnect();
    await flush();
    env.transport.fail(queryIndex, new NacosConnectionError('stale failure'));
    await flush();

    assert.strictEqual(entry.version, 1);
    assert.strictEqual(entry.record?.content, 'v1');
    assert.strictEqual(entry.consistentWithServer, false);
    assert.deepStrictEqual(env.errors, []);
  });

  it('CFG-72: a push from a previous connection epoch is ignored', async () => {
    const env = makePipeline();
    await subscribeAndConfirm(
      env,
      () => {
        /* seed only */
      },
      'v1',
    );
    const requestsBefore = env.transport.requests.length;
    env.transport.epoch += 1;

    await env.transport.push(
      { dataId: 'd', group: 'g', tenant: 'public' },
      env.transport.epoch - 1,
    );
    await flush();

    assert.strictEqual(env.transport.requests.length, requestsBefore);
    assert.strictEqual(entryOf(env.pipeline).consistentWithServer, true);
    assert.deepStrictEqual(env.errors, []);
  });
});
