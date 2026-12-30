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
  CONFIG_LISTENER_BLOCKED_MS,
  CONFIG_PERIODIC_CHECK_INTERVAL_MS,
  CONFIG_RETRY_INITIAL_DELAY_MS,
  ConfigPipeline,
  LocalReadInfo,
  rawContentMd5,
} from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { ConfigListener } from '../../../packages/client/src/config/interface';

import {
  NacosConnectionError,
  NacosError,
  NacosErrorCode,
} from '../../../packages/client/src/common/errors';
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

interface TestListenerState {
  fn: ConfigListener;
  deliveredMd5: string | null;
  inProgress: boolean;
  blockedTimer: NodeJS.Timeout | null;
  removed: boolean;
}

interface TestAttempt {
  version: number;
  token: number;
  controller: AbortController;
}

interface TestEntry {
  key: string;
  record: {
    content: string | null;
    md5: string;
    source: string;
    encryptedDataKey?: string;
  } | null;
  version: number;
  listeners: TestListenerState[];
  retryTimer: NodeJS.Timeout | null;
  retryDelayMs: number;
  nonRetryableVersion: number | null;
  attempt: TestAttempt | null;
  attemptToken: number;
  usingFailover: boolean;
}

interface InternalPipeline {
  _entries: Map<string, TestEntry>;
  _queryEntry(entry: TestEntry): Promise<void>;
}

interface ServerState {
  content: string;
  encryptedDataKey?: string;
  present?: boolean;
}

function makePipeline(options: { snapshot?: MemorySnapshot } = {}) {
  const transport = new ControlledConfigTransport();
  const snapshot = options.snapshot ?? new MemorySnapshot();
  const namespace = 'public';
  const proxy = new GrpcConfigProxy({ transportClient: transport, namespace, logger: noop });
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const localReads: LocalReadInfo[] = [];
  const pipeline = new ConfigPipeline({
    transport,
    proxy,
    snapshot,
    namespace,
    snapshotKey: (dataId, group) => `${group}/${dataId}`,
    onError: (error) => errors.push(error),
    onLocalRead: (info) => localReads.push(info),
    logger: noop,
    timers: clock,
  });
  return { pipeline, transport, snapshot, clock, errors, localReads };
}

function internalOf(pipeline: ConfigPipeline): InternalPipeline {
  return pipeline as unknown as InternalPipeline;
}

function entriesOf(pipeline: ConfigPipeline): Map<string, TestEntry> {
  return internalOf(pipeline)._entries;
}

function entryOf(pipeline: ConfigPipeline, key = 'd@@g'): TestEntry {
  const entry = entriesOf(pipeline).get(key);
  assert(entry, `expected entry ${key} to exist`);
  return entry;
}

async function commitViaQuery(pipeline: ConfigPipeline, entry: TestEntry): Promise<void> {
  await internalOf(pipeline)._queryEntry(entry);
  await flush();
}

/** Active (uncleared) FakeClock timers sorted by due time, excluding sync timers. */
function activeDueTimes(clock: FakeClock): number[] {
  const syncDelays = new Set([CONFIG_PERIODIC_CHECK_INTERVAL_MS, CONFIG_FULL_SYNC_INTERVAL_MS]);
  return clock.timers
    .filter((timer) => !timer.cleared && !syncDelays.has(timer.delay))
    .sort((a, b) => a.due - b.due || a.id - b.id)
    .map((timer) => timer.due);
}

function autoServer(getState: () => ServerState) {
  return (_message: unknown, type: string): unknown => {
    if (type === 'ConfigBatchListenRequest') {
      return { resultCode: 200, changedConfigs: [] };
    }
    const state = getState();
    if (state.present === false) {
      return { resultCode: 500, errorCode: 300, message: 'not exist' };
    }
    const response: Record<string, unknown> = { resultCode: 200, content: state.content };
    if (state.encryptedDataKey !== undefined) {
      response.encryptedDataKey = state.encryptedDataKey;
    }
    return response;
  };
}

function autoRequestsOfType(
  transport: ControlledConfigTransport,
  type: string,
): ControlledRequest[] {
  return transport.autoRequests.filter((request) => request.type === type);
}

describe('ConfigPipeline delivery outcomes, retries and blocked callbacks', () => {
  it('CFG-45: runs onResponse once per attempt for multiple listeners', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const filterContents: string[] = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterContents.push(ctx.content);
      },
    });
    const first: Array<string | null> = [];
    const second: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      first.push(content);
    });
    pipeline.subscribe('d', 'g', (content) => {
      second.push(content);
    });
    await flush();

    assert.deepStrictEqual(filterContents, ['v1']);
    assert.deepStrictEqual(first, ['v1']);
    assert.deepStrictEqual(second, ['v1']);
    assert.strictEqual(autoRequestsOfType(transport, 'ConfigQueryRequest').length, 1);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-32: retries a synchronously throwing listener after 1000ms without recalling others', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const filterContents: string[] = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterContents.push(ctx.content);
      },
    });
    const syncError = new Error('sync boom');
    let firstThrown = false;
    const firstCalls: Array<string | null> = [];
    const firstDelivered: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      if (!firstThrown) {
        firstThrown = true;
        throw syncError;
      }
      firstDelivered.push(content);
    };
    const secondCalls: Array<string | null> = [];
    const second = async (content: string | null) => {
      secondCalls.push(content);
    };
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', second);
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(firstDelivered, []);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(errors, [syncError]);
    assert.deepStrictEqual(filterContents, ['v1']);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);
    const entry = entryOf(pipeline);
    const firstState = entry.listeners.find((state) => state.fn === first);
    assert(firstState, 'expected the throwing listener to stay registered');
    assert.strictEqual(firstState.deliveredMd5, null);
    assert.strictEqual(firstState.inProgress, false);

    await clock.advance(999);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(filterContents, ['v1']);

    await clock.advance(1);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1', 'v1']);
    assert.deepStrictEqual(firstDelivered, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(filterContents, ['v1']);
    assert.deepStrictEqual(errors, [syncError]);
    assert.strictEqual(firstState.deliveredMd5, rawContentMd5('v1'));
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-35: retries a rejected listener at 1000ms and leaves the delivered one alone', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const rejection = new Error('async reject');
    let firstRejected = false;
    const firstCalls: Array<string | null> = [];
    const firstDelivered: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      if (!firstRejected) {
        firstRejected = true;
        return Promise.reject(rejection);
      }
      firstDelivered.push(content);
      return undefined;
    };
    const secondCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', (content) => {
      secondCalls.push(content);
    });
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(firstDelivered, []);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(errors, [rejection]);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    await clock.advance(999);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.strictEqual(filterCalls, 1);

    await clock.advance(1);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1', 'v1']);
    assert.deepStrictEqual(firstDelivered, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(errors, [rejection]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-36: (a) recovers both listeners after a retryable filter failure', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const filterError = new Error('filter failed');
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'flaky',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
        if (filterCalls === 1) throw filterError;
      },
    });
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      firstCalls.push(content);
    });
    pipeline.subscribe('d', 'g', (content) => {
      secondCalls.push(content);
    });
    await flush();

    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(firstCalls, []);
    assert.deepStrictEqual(secondCalls, []);
    assert.deepStrictEqual(errors, [filterError]);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    await clock.advance(1000);
    await flush();
    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(errors, [filterError]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-36: (b) retries only the rejected listener without rerunning the filter', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const rejection = new Error('listener rejected');
    let rejectedOnce = false;
    const firstCalls: Array<string | null> = [];
    const firstDelivered: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      if (!rejectedOnce) {
        rejectedOnce = true;
        return Promise.reject(rejection);
      }
      firstDelivered.push(content);
      return undefined;
    };
    const secondCalls: Array<string | null> = [];
    const secondDelivered: Array<string | null> = [];
    const second = (content: string | null) => {
      secondCalls.push(content);
      secondDelivered.push(content);
    };
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', second);
    await flush();

    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(firstDelivered, []);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(secondDelivered, ['v1']);
    assert.deepStrictEqual(errors, [rejection]);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    await clock.advance(1000);
    await flush();
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(firstCalls, ['v1', 'v1']);
    assert.deepStrictEqual(firstDelivered, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(secondDelivered, ['v1']);
    assert.deepStrictEqual(errors, [rejection]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-37: commits a newer value before the retry and delivers only the newer value', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const rejection = new Error('v1 failed');
    let firstFailed = false;
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      if (!firstFailed) {
        firstFailed = true;
        return Promise.reject(rejection);
      }
      return undefined;
    };
    const second = (content: string | null) => {
      secondCalls.push(content);
    };
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', second);
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    server.content = 'v2';
    await commitViaQuery(pipeline, entryOf(pipeline));

    assert.deepStrictEqual(firstCalls, ['v1', 'v2']);
    assert.deepStrictEqual(secondCalls, ['v1', 'v2']);
    assert.deepStrictEqual(errors, [rejection]);
    assert.deepStrictEqual(activeDueTimes(clock), []);

    await clock.advance(1500);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1', 'v2']);
    assert.deepStrictEqual(secondCalls, ['v1', 'v2']);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.version, 2);
    assert.strictEqual(entry.record?.content, 'v2');
    assert.deepStrictEqual(
      entry.listeners.map((listener) => listener.deliveredMd5),
      [rawContentMd5('v2'), rawContentMd5('v2')],
    );
  });

  it('CFG-38: delivers deletion immediately and cancels the pending retry', async () => {
    const { pipeline, transport, snapshot, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const filterContents: string[] = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterContents.push(ctx.content);
      },
    });
    const rejection = new Error('v1 failed');
    let firstFailed = false;
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      if (!firstFailed) {
        firstFailed = true;
        return Promise.reject(rejection);
      }
      return undefined;
    };
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', (content) => {
      secondCalls.push(content);
    });
    await flush();
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);
    assert.deepStrictEqual(filterContents, ['v1']);

    server.present = false;
    await commitViaQuery(pipeline, entryOf(pipeline));

    assert.deepStrictEqual(firstCalls, ['v1', null]);
    assert.deepStrictEqual(secondCalls, ['v1', null]);
    assert.deepStrictEqual(filterContents, ['v1']);
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    assert.deepStrictEqual(activeDueTimes(clock), []);
    assert.deepStrictEqual(errors, [rejection]);

    await clock.advance(61000);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1', null]);
    assert.deepStrictEqual(secondCalls, ['v1', null]);
    assert.deepStrictEqual(filterContents, ['v1']);
    assert.deepStrictEqual(entryOf(pipeline).record, {
      content: null,
      md5: '',
      source: 'server',
    });
  });

  it('CFG-54: unsubscribing a failed listener clears the retry when the other is delivered', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const rejection = new Error('fail');
    const firstCalls: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      return Promise.reject(rejection);
    };
    const secondCalls: Array<string | null> = [];
    const second = (content: string | null) => {
      secondCalls.push(content);
    };
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', second);
    await flush();
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);
    assert.deepStrictEqual(secondCalls, ['v1']);

    pipeline.unSubscribe('d', 'g', first);
    await flush();

    assert.deepStrictEqual(activeDueTimes(clock), []);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.retryTimer, null);
    assert.deepStrictEqual(
      entry.listeners.map((state) => state.removed),
      [false],
    );

    await clock.advance(61000);
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(errors, [rejection]);
  });

  it('CFG-29: removing one failed listener during a retry still recovers the others', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const firstError = new Error('first fail');
    const secondError = new Error('second fail');
    let firstAttempt = 0;
    let secondAttempt = 0;
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    const secondDelivered: Array<string | null> = [];
    const first = (content: string | null) => {
      firstCalls.push(content);
      firstAttempt += 1;
      if (firstAttempt === 1) return Promise.reject(firstError);
      return undefined;
    };
    const second = (content: string | null) => {
      secondCalls.push(content);
      secondAttempt += 1;
      if (secondAttempt === 1) return Promise.reject(secondError);
      secondDelivered.push(content);
      return undefined;
    };
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', second);
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(secondDelivered, []);
    assert.deepStrictEqual(errors, [firstError, secondError]);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    pipeline.unSubscribe('d', 'g', first);
    await flush();
    // L2 is still due, so the retry timer stays armed for it.
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);
    assert.notStrictEqual(entryOf(pipeline).retryTimer, null);

    await clock.advance(1000);
    await flush();
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1', 'v1']);
    assert.deepStrictEqual(secondDelivered, ['v1']);
    assert.deepStrictEqual(errors, [firstError, secondError]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-30: removing the last listener during a retry clears timers and cancels requests', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const rejection = new Error('fail');
    const listenerCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      listenerCalls.push(content);
      return Promise.reject(rejection);
    });
    await flush();
    assert.deepStrictEqual(listenerCalls, ['v1']);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);
    const requestsBefore = transport.autoRequests.length;

    pipeline.unSubscribe('d', 'g');
    await flush();

    assert.strictEqual(entriesOf(pipeline).size, 0);
    assert.deepStrictEqual(activeDueTimes(clock), []);
    assert.strictEqual(transport.autoRequests.length, requestsBefore + 1);
    const unlisten = transport.autoRequests[transport.autoRequests.length - 1];
    assert.strictEqual(unlisten.type, 'ConfigBatchListenRequest');
    assert.strictEqual(unlisten.message.listen, false);

    await clock.advance(61000);
    await flush();
    assert.deepStrictEqual(listenerCalls, ['v1']);
    assert.strictEqual(filterCalls, 1);
    assert.strictEqual(transport.autoRequests.length, requestsBefore + 1);
    assert.deepStrictEqual(errors, [rejection]);
  });

  it('CFG-55: close before a listener retry cancels the retry and timers', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const rejection = new Error('fail');
    const listenerCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      listenerCalls.push(content);
      return Promise.reject(rejection);
    });
    await flush();
    assert.deepStrictEqual(listenerCalls, ['v1']);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    pipeline.close();
    await flush();

    assert.strictEqual(entriesOf(pipeline).size, 0);
    assert.deepStrictEqual(activeDueTimes(clock), []);
    const requestsAfterClose = transport.autoRequests.length;

    await clock.advance(61000);
    await flush();
    assert.deepStrictEqual(listenerCalls, ['v1']);
    assert.strictEqual(transport.autoRequests.length, requestsAfterClose);
    assert.deepStrictEqual(errors, [rejection]);
  });

  it('CFG-55: close drops a late query result without committing or calling listeners', async () => {
    const { pipeline, transport, snapshot, clock, errors } = makePipeline();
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
    assert.strictEqual(transport.requests[0].type, 'ConfigQueryRequest');

    pipeline.close();
    await flush();
    assert.strictEqual(entriesOf(pipeline).size, 0);
    assert.deepStrictEqual(activeDueTimes(clock), []);

    transport.respond(0, { resultCode: 200, content: 'late' });
    await flush();

    assert.deepStrictEqual(received, []);
    assert.strictEqual(filterCalls, 0);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    assert.strictEqual(transport.requests.length, 1);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-31: resubscribing during a pending filter call delivers once and discards the old attempt', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const filterCalls: Array<{ ctx: ConfigFilterContext; pending?: Deferred }> = [];
    pipeline.addConfigFilter({
      name: 'slow-first',
      order: 1,
      onResponse: (ctx) => {
        const call: { ctx: ConfigFilterContext; pending?: Deferred } = { ctx };
        filterCalls.push(call);
        if (filterCalls.length === 1) {
          call.pending = deferred();
          return call.pending.promise;
        }
        return undefined;
      },
    });
    const firstReceived: Array<string | null> = [];
    const secondReceived: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      firstReceived.push(content);
    });
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.requests[0].type, 'ConfigQueryRequest');
    transport.respond(0, { resultCode: 200, content: 'v1' });
    await flush();
    assert.strictEqual(filterCalls.length, 1);
    assert.strictEqual(filterCalls[0].ctx.signal.aborted, false);
    assert.strictEqual(transport.requests.length, 2);
    assert.strictEqual(transport.requests[1].type, 'ConfigBatchListenRequest');
    transport.respond(1, { resultCode: 200, changedConfigs: [] });
    await flush();

    pipeline.unSubscribe('d', 'g');
    await flush();
    assert.strictEqual(filterCalls[0].ctx.signal.aborted, true);
    assert.strictEqual(transport.requests.length, 3);
    assert.strictEqual(transport.requests[2].type, 'ConfigBatchListenRequest');
    assert.strictEqual(transport.requests[2].message.listen, false);
    transport.respond(2, { resultCode: 200, changedConfigs: [] });
    await flush();

    pipeline.subscribe('d', 'g', (content) => {
      secondReceived.push(content);
    });
    await flush();
    assert.strictEqual(transport.requests.length, 4);
    assert.strictEqual(transport.requests[3].type, 'ConfigQueryRequest');
    transport.respond(3, { resultCode: 200, content: 'v1' });
    await flush();
    assert.deepStrictEqual(secondReceived, ['v1']);
    assert.deepStrictEqual(firstReceived, []);
    assert.strictEqual(filterCalls.length, 2);
    assert.strictEqual(transport.requests.length, 5);
    transport.respond(4, { resultCode: 200, changedConfigs: [] });
    await flush();

    const oldCall = filterCalls[0];
    const oldPending = oldCall.pending;
    assert(oldPending, 'expected the first filter call to be pending');
    oldCall.ctx.content = 'stale-old';
    oldPending.resolve();
    await flush();

    assert.deepStrictEqual(secondReceived, ['v1']);
    assert.deepStrictEqual(firstReceived, []);
    assert.strictEqual(filterCalls.length, 2);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(entryOf(pipeline).listeners[0].deliveredMd5, rawContentMd5('v1'));
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-47: a non-retryable filter failure retries only when the version changes', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const nonRetryable = Object.assign(new Error('bad input'), { retryable: false });
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'gate',
      order: 1,
      onResponse: (ctx) => {
        filterCalls += 1;
        if (ctx.content === 'v1') throw nonRetryable;
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(errors, [nonRetryable]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.listeners[0].deliveredMd5, null);

    await clock.advance(130000);
    await flush();
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(errors, [nonRetryable]);

    server.content = 'v2';
    await commitViaQuery(pipeline, entry);

    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(received, ['v2']);
    assert.deepStrictEqual(errors, [nonRetryable]);
    assert.strictEqual(entry.listeners[0].deliveredMd5, rawContentMd5('v2'));
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-48: retry delay backs off 1s..60s and resets on a new version', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const listenerCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      listenerCalls.push(content);
      return Promise.reject(new Error(`fail ${listenerCalls.length}`));
    });
    await flush();

    assert.strictEqual(listenerCalls.length, 1);
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(activeDueTimes(clock), [1000]);

    const dues = [1000];
    for (const advance of [1000, 2000, 4000, 8000, 16000, 32000, 60000]) {
      await clock.advance(advance);
      await flush();
      const active = activeDueTimes(clock);
      assert.strictEqual(active.length, 1);
      dues.push(active[0]);
    }
    // Scheduling timestamps cover intervals 1s, 2s, 4s, 8s, 16s, 32s, 60s, 60s.
    assert.deepStrictEqual(dues, [1000, 3000, 7000, 15000, 31000, 63000, 123000, 183000]);
    assert.strictEqual(listenerCalls.length, 8);
    assert.strictEqual(filterCalls, 1);
    assert.strictEqual(clock.now, 123000);
    assert.deepStrictEqual(activeDueTimes(clock), [183000]);
    assert.strictEqual(errors.length, 8);

    server.content = 'v2';
    await commitViaQuery(pipeline, entryOf(pipeline));
    // The pending 60s retry is replaced by a fresh 1s retry for the new version.
    assert.strictEqual(listenerCalls[listenerCalls.length - 1], 'v2');
    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(activeDueTimes(clock), [124000]);
    assert.strictEqual(clock.now, 123000);

    await clock.advance(1000);
    await flush();
    assert.strictEqual(listenerCalls.length, 10);
    assert.strictEqual(listenerCalls[9], 'v2');
    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(activeDueTimes(clock), [126000]);
    assert.strictEqual(errors.length, 10);
  });

  it('CFG-56: a listener that always fails stays capped at 60s while the other is not recalled', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const failingCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      failingCalls.push(content);
      return Promise.reject(new Error('always fails'));
    });
    const healthyCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      healthyCalls.push(content);
    });
    await flush();
    assert.deepStrictEqual(healthyCalls, ['v1']);
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(activeDueTimes(clock), [1000]);

    const dues = [1000];
    for (const advance of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      await clock.advance(advance);
      await flush();
      const active = activeDueTimes(clock);
      assert.strictEqual(active.length, 1);
      dues.push(active[0]);
    }
    assert.deepStrictEqual(dues, [1000, 3000, 7000, 15000, 31000, 63000, 123000, 183000, 243000]);
    assert.strictEqual(failingCalls.length, 9);
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(healthyCalls, ['v1']);
    assert.deepStrictEqual(activeDueTimes(clock), [243000]);
    assert.strictEqual(errors.length, 9);
  });

  it('CFG-49: a busy listener receives only the latest version when it settles', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const filterContents: string[] = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterContents.push(ctx.content);
      },
    });
    const received: Array<string | null> = [];
    const pending: Deferred[] = [];
    const listener = (content: string | null) => {
      received.push(content);
      const next = deferred();
      pending.push(next);
      return next.promise;
    };
    pipeline.subscribe('d', 'g', listener);
    await flush();
    assert.deepStrictEqual(received, ['v1']);
    assert.strictEqual(pending.length, 1);
    assert.deepStrictEqual(filterContents, ['v1']);

    server.content = 'v2';
    await commitViaQuery(pipeline, entryOf(pipeline));
    server.content = 'v3';
    await commitViaQuery(pipeline, entryOf(pipeline));

    assert.deepStrictEqual(received, ['v1']);
    assert.deepStrictEqual(filterContents, ['v1']);
    assert.strictEqual(pending.length, 1);

    pending[0].resolve();
    await flush();
    assert.deepStrictEqual(received, ['v1', 'v3']);
    assert.deepStrictEqual(filterContents, ['v1', 'v3']);
    assert.strictEqual(pending.length, 2);
    assert.strictEqual(entryOf(pipeline).listeners[0].inProgress, true);

    pending[1].resolve();
    await flush();
    assert.deepStrictEqual(received, ['v1', 'v3']);
    assert.strictEqual(entryOf(pipeline).listeners[0].deliveredMd5, rawContentMd5('v3'));
    assert.deepStrictEqual(activeDueTimes(clock), []);
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-57: a never-settling callback emits one blocked error after 60s and records a later settlement', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const firstCalls: Array<string | null> = [];
    const pending = deferred();
    const first = (content: string | null) => {
      firstCalls.push(content);
      if (firstCalls.length === 1) return pending.promise;
      return undefined;
    };
    const secondCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', first);
    pipeline.subscribe('d', 'g', (content) => {
      secondCalls.push(content);
    });
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.strictEqual(filterCalls, 1);
    assert.strictEqual(errors.length, 0);

    await clock.advance(CONFIG_LISTENER_BLOCKED_MS - 1);
    await flush();
    assert.strictEqual(errors.length, 0);

    await clock.advance(1);
    await flush();
    const blocked = errors.filter(
      (error): error is NacosError =>
        error instanceof NacosError && error.code === NacosErrorCode.LISTENER_BLOCKED,
    );
    assert.strictEqual(blocked.length, 1);
    assert.strictEqual(blocked[0].code, 'NACOS_LISTENER_BLOCKED');
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(firstCalls.length, 1);

    server.content = 'v2';
    await commitViaQuery(pipeline, entryOf(pipeline));
    assert.deepStrictEqual(secondCalls, ['v1', 'v2']);
    assert.strictEqual(firstCalls.length, 1);
    assert.strictEqual(filterCalls, 2);

    await clock.advance(60000);
    await flush();
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(firstCalls.length, 1);

    pending.resolve();
    await flush();
    assert.deepStrictEqual(firstCalls, ['v1', 'v2']);
    assert.deepStrictEqual(secondCalls, ['v1', 'v2']);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.listeners[0].deliveredMd5, rawContentMd5('v2'));
    assert.strictEqual(entry.listeners[0].inProgress, false);
    assert.strictEqual(filterCalls, 3);
    assert.strictEqual(errors.length, 1);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-58: an old callback settling after resubscribe does not advance the new listener', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'pass',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
      },
    });
    const calls: Array<string | null> = [];
    const pending: Deferred[] = [];
    const listener = (content: string | null) => {
      calls.push(content);
      const next = deferred();
      pending.push(next);
      return next.promise;
    };
    const otherCalls: Array<string | null> = [];
    const other = (content: string | null) => {
      otherCalls.push(content);
    };
    pipeline.subscribe('d', 'g', listener);
    pipeline.subscribe('d', 'g', other);
    await flush();

    assert.deepStrictEqual(calls, ['v1']);
    assert.deepStrictEqual(otherCalls, ['v1']);
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(filterCalls, 1);

    pipeline.unSubscribe('d', 'g', listener);
    await flush();
    assert.strictEqual(entriesOf(pipeline).get('d@@g')?.listeners.length, 1);

    pipeline.subscribe('d', 'g', listener);
    await flush();

    assert.deepStrictEqual(calls, ['v1', 'v1']);
    assert.strictEqual(pending.length, 2);
    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(otherCalls, ['v1']);
    const entry = entryOf(pipeline);
    const newState = entry.listeners.find((state) => state.fn === listener);
    assert(newState, 'expected the new listener state to exist');
    assert.strictEqual(newState.inProgress, true);
    assert.strictEqual(newState.deliveredMd5, null);

    pending[0].resolve();
    await flush();

    assert.deepStrictEqual(calls, ['v1', 'v1']);
    assert.strictEqual(newState.inProgress, true);
    assert.strictEqual(newState.deliveredMd5, null);
    assert.deepStrictEqual(otherCalls, ['v1']);
    assert.deepStrictEqual(activeDueTimes(clock), [clock.now + CONFIG_LISTENER_BLOCKED_MS]);

    pending[1].resolve();
    await flush();

    assert.strictEqual(newState.inProgress, false);
    assert.strictEqual(newState.deliveredMd5, rawContentMd5('v1'));
    assert.deepStrictEqual(calls, ['v1', 'v1']);
    assert.deepStrictEqual(otherCalls, ['v1']);
    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-25: a listener joining during a filter retry receives the value when the filter recovers', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const filterError = new Error('filter failed');
    let filterCalls = 0;
    pipeline.addConfigFilter({
      name: 'recovering',
      order: 1,
      onResponse: () => {
        filterCalls += 1;
        if (filterCalls === 1) throw filterError;
      },
    });
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      firstCalls.push(content);
    });
    await flush();
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(firstCalls, []);
    assert.deepStrictEqual(errors, [filterError]);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    pipeline.subscribe('d', 'g', (content) => {
      secondCalls.push(content);
    });
    await flush();
    assert.strictEqual(filterCalls, 1);
    assert.deepStrictEqual(secondCalls, []);
    assert.strictEqual(autoRequestsOfType(transport, 'ConfigQueryRequest').length, 1);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);

    await clock.advance(1000);
    await flush();
    assert.strictEqual(filterCalls, 2);
    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(errors, [filterError]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  async function runSlowFilterOrder(resolveNewerFirst: boolean) {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const filterCalls: Array<{ ctx: ConfigFilterContext; pending: Deferred }> = [];
    pipeline.addConfigFilter({
      name: 'slow',
      order: 1,
      onResponse: (ctx) => {
        const pending = deferred();
        filterCalls.push({ ctx, pending });
        return pending.promise;
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.strictEqual(filterCalls.length, 1);
    assert.strictEqual(filterCalls[0].ctx.content, 'v1');
    assert.strictEqual(filterCalls[0].ctx.signal.aborted, false);

    server.content = 'v2';
    await commitViaQuery(pipeline, entryOf(pipeline));

    assert.strictEqual(filterCalls.length, 2);
    assert.strictEqual(filterCalls[1].ctx.content, 'v2');
    assert.strictEqual(filterCalls[0].ctx.signal.aborted, true);
    assert.strictEqual(filterCalls[1].ctx.signal.aborted, false);
    assert.deepStrictEqual(received, []);

    const resolveCall = (index: number) => {
      const call = filterCalls[index];
      call.ctx.content = `T:${call.ctx.content}`;
      call.pending.resolve();
    };

    if (resolveNewerFirst) {
      resolveCall(1);
      await flush();
      assert.deepStrictEqual(received, ['T:v2']);
      resolveCall(0);
      await flush();
    } else {
      resolveCall(0);
      await flush();
      assert.deepStrictEqual(received, []);
      resolveCall(1);
      await flush();
    }

    assert.deepStrictEqual(received, ['T:v2']);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.version, 2);
    assert.strictEqual(entry.listeners[0].deliveredMd5, rawContentMd5('v2'));
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(activeDueTimes(clock), []);
    return { filterCalls, received };
  }

  it('CFG-26: a slow older filter result is dropped when the newer result resolves first', async () => {
    const { filterCalls, received } = await runSlowFilterOrder(true);
    assert.strictEqual(filterCalls.length, 2);
    assert.deepStrictEqual(received, ['T:v2']);
  });

  it('CFG-26: a slow older filter result is dropped when the older result resolves first', async () => {
    const { filterCalls, received } = await runSlowFilterOrder(false);
    assert.strictEqual(filterCalls.length, 2);
    assert.deepStrictEqual(received, ['T:v2']);
  });

  it('CFG-27: committing a newer version with another data key cancels the old retry', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1', encryptedDataKey: 'EDK-A' };
    transport.autoRespond = autoServer(() => server);
    const filterError = new Error('A failed');
    const filterCalls: Array<{ content: string; encryptedDataKey?: string }> = [];
    pipeline.addConfigFilter({
      name: 'edk-aware',
      order: 1,
      onResponse: (ctx) => {
        filterCalls.push({ content: ctx.content, encryptedDataKey: ctx.encryptedDataKey });
        if (ctx.content === 'v1') throw filterError;
        ctx.content = `T:${ctx.content}`;
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.strictEqual(filterCalls.length, 1);
    assert.strictEqual(filterCalls[0].encryptedDataKey, 'EDK-A');
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(errors, [filterError]);
    assert.deepStrictEqual(activeDueTimes(clock), [CONFIG_RETRY_INITIAL_DELAY_MS]);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.version, 1);

    server.content = 'v2';
    server.encryptedDataKey = 'EDK-B';
    await commitViaQuery(pipeline, entry);

    assert.strictEqual(filterCalls.length, 2);
    assert.strictEqual(filterCalls[1].encryptedDataKey, 'EDK-B');
    assert.deepStrictEqual(received, ['T:v2']);
    assert.deepStrictEqual(errors, [filterError]);
    assert.strictEqual(entry.version, 2);
    assert.strictEqual(entry.record?.content, 'v2');
    assert.strictEqual(entry.record?.encryptedDataKey, 'EDK-B');
    assert.strictEqual(entry.listeners[0].deliveredMd5, rawContentMd5('v2'));
    assert.deepStrictEqual(activeDueTimes(clock), []);

    await clock.advance(1000);
    await flush();
    await clock.advance(60000);
    await flush();
    assert.strictEqual(filterCalls.length, 2);
    assert.deepStrictEqual(received, ['T:v2']);
    assert.deepStrictEqual(errors, [filterError]);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-44: transformed content reaches only the callback, never the entry or snapshot', async () => {
    const { pipeline, transport, snapshot, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'raw' }));
    pipeline.addConfigFilter({
      name: 'prefix',
      order: 1,
      onResponse: (ctx) => {
        ctx.content = `T:${ctx.content}`;
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['T:raw']);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.record?.content, 'raw');
    assert.strictEqual(entry.record?.md5, rawContentMd5('raw'));
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'raw');
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-61: async filter failures keep listener progress unchanged and schedule retries for each source', async () => {
    const cases: Array<{
      source: 'server' | 'snapshot' | 'failover';
      setup: (env: ReturnType<typeof makePipeline>) => void;
    }> = [
      {
        source: 'server',
        setup: ({ transport }) => {
          transport.autoRespond = autoServer(() => ({ content: 'S' }));
        },
      },
      {
        source: 'snapshot',
        setup: ({ transport, snapshot }) => {
          snapshot.snapshots.set('g/d', 'C');
          transport.autoRespond = () => {
            throw new NacosConnectionError('down');
          };
        },
      },
      {
        source: 'failover',
        setup: ({ snapshot }) => {
          snapshot.setFailover('g/d', 'F');
        },
      },
    ];

    for (const testCase of cases) {
      const env = makePipeline();
      testCase.setup(env);
      const filterError = new Error(`filter failed for ${testCase.source}`);
      const sources: Array<string | undefined> = [];
      let filterCalls = 0;
      env.pipeline.addConfigFilter({
        name: 'failing',
        order: 1,
        onResponse: async (ctx) => {
          filterCalls += 1;
          sources.push(ctx.source);
          await Promise.resolve();
          throw filterError;
        },
      });
      const received: Array<string | null> = [];
      env.pipeline.subscribe('d', 'g', (content) => {
        received.push(content);
      });
      await flush();

      assert.strictEqual(received.length, 0, `${testCase.source}: listener must not be called`);
      const entry = entryOf(env.pipeline);
      assert.strictEqual(
        entry.listeners[0].deliveredMd5,
        null,
        `${testCase.source}: deliveredMd5 stays null`,
      );
      assert.strictEqual(filterCalls, 1, `${testCase.source}: initial filter call`);
      assert.deepStrictEqual(sources, [testCase.source], `${testCase.source}: filter source`);
      assert.strictEqual(
        env.errors.filter((error) => error === filterError).length,
        1,
        `${testCase.source}: first filter error`,
      );
      assert.deepStrictEqual(
        activeDueTimes(env.clock),
        [CONFIG_RETRY_INITIAL_DELAY_MS],
        `${testCase.source}: retry armed`,
      );
      if (testCase.source === 'failover') {
        assert.strictEqual(env.transport.requests.length, 0);
        assert.strictEqual(env.localReads.length, 1);
      }

      await env.clock.advance(CONFIG_RETRY_INITIAL_DELAY_MS);
      await flush();
      assert.strictEqual(filterCalls, 2, `${testCase.source}: retry filter call`);
      assert.strictEqual(received.length, 0, `${testCase.source}: listener still not called`);
      assert.strictEqual(
        entry.listeners[0].deliveredMd5,
        null,
        `${testCase.source}: deliveredMd5 still null`,
      );
      assert.strictEqual(
        env.errors.filter((error) => error === filterError).length,
        2,
        `${testCase.source}: second filter error`,
      );
      assert.deepStrictEqual(
        activeDueTimes(env.clock),
        [3000],
        `${testCase.source}: next retry follows backoff`,
      );
    }
  });

  it('CFG-52: a confirmed deletion delivers null without running filters', async () => {
    const { pipeline, transport, snapshot, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const filterCalls: Array<{ content: string; source?: string }> = [];
    let publishCalls = 0;
    pipeline.addConfigFilter({
      name: 'stub',
      order: 1,
      onPublish: () => {
        publishCalls += 1;
      },
      onResponse: (ctx) => {
        filterCalls.push({ content: ctx.content, source: ctx.source });
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['v1']);
    assert.deepStrictEqual(filterCalls, [{ content: 'v1', source: 'server' }]);
    assert.strictEqual(publishCalls, 0);
    const entry = entryOf(pipeline);
    assert.strictEqual(entry.record?.content, 'v1');
    assert.strictEqual(snapshot.snapshots.has('g/d'), true);

    server.present = false;
    await commitViaQuery(pipeline, entry);

    assert.deepStrictEqual(received, ['v1', null]);
    assert.deepStrictEqual(filterCalls, [{ content: 'v1', source: 'server' }]);
    assert.strictEqual(publishCalls, 0);
    assert.deepStrictEqual(entry.record, { content: null, md5: '', source: 'server' });
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    assert.strictEqual(entry.listeners[0].deliveredMd5, rawContentMd5(null));
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(activeDueTimes(clock), []);

    // Empty content is an ordinary value: filters run, and it is distinct from null.
    server.present = true;
    server.content = '';
    await commitViaQuery(pipeline, entry);

    assert.deepStrictEqual(received, ['v1', null, '']);
    assert.deepStrictEqual(filterCalls, [
      { content: 'v1', source: 'server' },
      { content: '', source: 'server' },
    ]);
    assert.strictEqual(publishCalls, 0);
    assert.strictEqual(entry.record?.content, '');
    assert.strictEqual(entry.record?.md5, rawContentMd5(''));
    assert.notStrictEqual(entry.record?.md5, rawContentMd5(null));

    server.present = false;
    await commitViaQuery(pipeline, entry);

    assert.deepStrictEqual(received, ['v1', null, '', null]);
    assert.deepStrictEqual(filterCalls, [
      { content: 'v1', source: 'server' },
      { content: '', source: 'server' },
    ]);
    assert.strictEqual(publishCalls, 0);
    assert.deepStrictEqual(entry.record, { content: null, md5: '', source: 'server' });
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    assert.strictEqual(entry.listeners[0].deliveredMd5, rawContentMd5(null));
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-59: records with and without encryptedDataKey from each source reach filters unchanged', async () => {
    // Failover reads pair the content file with its optional data-key file (KMS Spec §3),
    // so filters receive the same content/encryptedDataKey context as server and snapshot reads.
    const cases: Array<{
      label: string;
      source: 'server' | 'snapshot' | 'failover';
      content: string;
      encryptedDataKey?: string;
      setup: (env: ReturnType<typeof makePipeline>) => void;
    }> = [
      {
        label: 'server with encryptedDataKey',
        source: 'server',
        content: 'S-cipher',
        encryptedDataKey: 'EDK-S',
        setup: ({ transport }) => {
          transport.autoRespond = autoServer(() => ({
            content: 'S-cipher',
            encryptedDataKey: 'EDK-S',
          }));
        },
      },
      {
        label: 'server without encryptedDataKey',
        source: 'server',
        content: 'S-plain',
        setup: ({ transport }) => {
          transport.autoRespond = autoServer(() => ({ content: 'S-plain' }));
        },
      },
      {
        label: 'snapshot with encryptedDataKey',
        source: 'snapshot',
        content: 'C-cipher',
        encryptedDataKey: 'EDK-C',
        setup: ({ transport, snapshot }) => {
          snapshot.records.set('g/d', { content: 'C-cipher', encryptedDataKey: 'EDK-C' });
          snapshot.snapshots.set('g/d', 'C-cipher');
          transport.autoRespond = () => {
            throw new NacosConnectionError('down');
          };
        },
      },
      {
        label: 'snapshot without encryptedDataKey',
        source: 'snapshot',
        content: 'C-plain',
        setup: ({ transport, snapshot }) => {
          snapshot.snapshots.set('g/d', 'C-plain');
          transport.autoRespond = () => {
            throw new NacosConnectionError('down');
          };
        },
      },
      {
        label: 'failover without encryptedDataKey',
        source: 'failover',
        content: 'F-plain',
        setup: ({ snapshot }) => {
          snapshot.setFailover('g/d', 'F-plain');
        },
      },
      {
        label: 'failover with ciphertext content and no encryptedDataKey',
        source: 'failover',
        content: 'cipher-kms-aes-256-ct',
        setup: ({ snapshot }) => {
          snapshot.setFailover('g/d', 'cipher-kms-aes-256-ct');
        },
      },
      {
        label: 'failover with encryptedDataKey',
        source: 'failover',
        content: 'F-cipher',
        encryptedDataKey: 'EDK-F',
        setup: ({ snapshot }) => {
          snapshot.setFailover('g/d', 'F-cipher', 2);
          snapshot.setFailoverDataKey('g/d', 'EDK-F', 20);
        },
      },
    ];

    for (const testCase of cases) {
      const env = makePipeline();
      testCase.setup(env);
      const seen: Array<{
        dataId: string;
        group: string;
        namespace: string;
        source?: string;
        content: string;
        encryptedDataKey?: string;
      }> = [];
      env.pipeline.addConfigFilter({
        name: `stub-${testCase.label}`,
        order: 1,
        onResponse: (ctx) => {
          seen.push({
            dataId: ctx.dataId,
            group: ctx.group,
            namespace: ctx.namespace,
            source: ctx.source,
            content: ctx.content,
            encryptedDataKey: ctx.encryptedDataKey,
          });
        },
      });
      const received: Array<string | null> = [];
      env.pipeline.subscribe('d', 'g', (content) => {
        received.push(content);
      });
      await flush();

      assert.strictEqual(seen.length, 1, `${testCase.label}: filter runs once`);
      assert.deepStrictEqual(
        seen[0],
        {
          dataId: 'd',
          group: 'g',
          namespace: 'public',
          source: testCase.source,
          content: testCase.content,
          encryptedDataKey: testCase.encryptedDataKey,
        },
        `${testCase.label}: filter context unchanged`,
      );
      assert.deepStrictEqual(
        received,
        [testCase.content],
        `${testCase.label}: listener receives the raw record`,
      );
      const entry = entryOf(env.pipeline);
      assert.strictEqual(entry.record?.source, testCase.source, `${testCase.label}: record source`);
      assert.strictEqual(
        entry.record?.content,
        testCase.content,
        `${testCase.label}: record content`,
      );
      assert.strictEqual(
        entry.record?.encryptedDataKey,
        testCase.encryptedDataKey,
        `${testCase.label}: record encryptedDataKey`,
      );
      assert.strictEqual(entry.version, 1, `${testCase.label}: single commit`);
      assert.strictEqual(
        entry.listeners[0].deliveredMd5,
        rawContentMd5(testCase.content),
        `${testCase.label}: delivered md5 uses raw content`,
      );
      if (testCase.source === 'snapshot') {
        assert.strictEqual(env.errors.length, 1, `${testCase.label}: query failure only`);
        assert(
          env.errors[0] instanceof NacosConnectionError,
          `${testCase.label}: connection error`,
        );
      } else {
        assert.deepStrictEqual(env.errors, [], `${testCase.label}: no errors`);
      }
      assert.deepStrictEqual(activeDueTimes(env.clock), [], `${testCase.label}: no retry timer`);
    }
  });

  it('CFG-45: an earlier callback unsubscribing a later due listener prevents its call', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    const second = (content: string | null) => {
      secondCalls.push(content);
    };
    pipeline.subscribe('d', 'g', (content) => {
      firstCalls.push(content);
      pipeline.unSubscribe('d', 'g', second);
    });
    pipeline.subscribe('d', 'g', second);
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(entryOf(pipeline).listeners.length, 1);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-45: close from the first due callback prevents later due listeners from running', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    transport.autoRespond = autoServer(() => ({ content: 'v1' }));
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      firstCalls.push(content);
      pipeline.close();
    });
    pipeline.subscribe('d', 'g', (content) => {
      secondCalls.push(content);
    });
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(entriesOf(pipeline).size, 0);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });

  it('CFG-52: an earlier deletion callback unsubscribing a later listener prevents its null delivery', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    const server: ServerState = { content: 'v1' };
    transport.autoRespond = autoServer(() => server);
    const firstCalls: Array<string | null> = [];
    const secondCalls: Array<string | null> = [];
    const second = (content: string | null) => {
      secondCalls.push(content);
    };
    pipeline.subscribe('d', 'g', (content) => {
      firstCalls.push(content);
      if (content === null) {
        pipeline.unSubscribe('d', 'g', second);
      }
    });
    pipeline.subscribe('d', 'g', second);
    await flush();

    assert.deepStrictEqual(firstCalls, ['v1']);
    assert.deepStrictEqual(secondCalls, ['v1']);
    server.present = false;
    await commitViaQuery(pipeline, entryOf(pipeline));

    assert.deepStrictEqual(firstCalls, ['v1', null]);
    assert.deepStrictEqual(secondCalls, ['v1']);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(activeDueTimes(clock), []);
  });
});
