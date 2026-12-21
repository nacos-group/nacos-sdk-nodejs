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
import {
  ConfigPipeline,
  LocalReadInfo,
  rawContentMd5,
} from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';
import {
  ControlledConfigTransport,
  ControlledRequest,
} from '../../support/config_controlled_transport';
import { FakeClock, flush } from '../../support/fake_clock';
import { MemorySnapshot } from '../../support/memory_snapshot';

const noop = { info() {}, warn() {}, error() {} };

interface TestEntry {
  record: { content: string | null; md5: string; source: string } | null;
  listeners: Array<{ removed: boolean; deliveredMd5: string | null; inProgress: boolean }>;
  version: number;
}

interface FixtureOptions {
  transport?: ControlledConfigTransport;
  snapshot?: MemorySnapshot;
  namespace?: string;
}

function makePipeline(options: FixtureOptions = {}) {
  const transport = options.transport ?? new ControlledConfigTransport();
  const snapshot = options.snapshot ?? new MemorySnapshot();
  const namespace = options.namespace ?? 'public';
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

function entriesOf(pipeline: ConfigPipeline): Map<string, TestEntry> {
  return (pipeline as unknown as { _entries: Map<string, TestEntry> })._entries;
}

function respondByRequest(
  queryResponse: unknown,
  listenResponse: unknown = { resultCode: 200, changedConfigs: [] },
): (message: unknown, type: string) => unknown {
  return (_message, type) => (type === 'ConfigBatchListenRequest' ? listenResponse : queryResponse);
}

function requestsOfType(transport: ControlledConfigTransport, type: string): ControlledRequest[] {
  return transport.autoRequests.filter((request) => request.type === type);
}

describe('ConfigPipeline subscription seeding and first delivery', () => {
  it('CFG-62: seeds a new subscription from a failover file once and delivers per listener', async () => {
    const { pipeline, transport, snapshot, errors, localReads } = makePipeline();
    snapshot.setFailover('g/d', 'F');
    transport.autoRespond = respondByRequest({ resultCode: 200, content: 'S' });
    const filterCalls: Array<{ source?: string; content: string }> = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterCalls.push({ source: ctx.source, content: ctx.content });
      },
    });
    const first: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      first.push(content);
    });
    await flush();

    assert.deepStrictEqual(first, ['F']);
    assert.deepStrictEqual(filterCalls, [{ source: 'failover', content: 'F' }]);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'failover' },
    ]);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.deepStrictEqual(errors, []);

    const second: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      second.push(content);
    });
    await flush();

    assert.deepStrictEqual(second, ['F']);
    assert.deepStrictEqual(first, ['F']);
    assert.strictEqual(localReads.length, 1);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
  });

  it('CFG-63: seeds from snapshot and delivers once on first listen', async () => {
    const { pipeline, transport, snapshot, errors, localReads } = makePipeline();
    await snapshot.save('g/d', 'cached');
    const connectionError = new NacosConnectionError('down');
    transport.autoRespond = () => {
      throw connectionError;
    };
    const filterCalls: Array<{ source?: string; content: string }> = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterCalls.push({ source: ctx.source, content: ctx.content });
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['cached']);
    assert.deepStrictEqual(filterCalls, [{ source: 'snapshot', content: 'cached' }]);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'snapshot' },
    ]);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0], connectionError);
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'cached');
    assert.deepStrictEqual(
      transport.autoRequests.map((request) => request.type),
      ['ConfigQueryRequest'],
    );
  });

  it('CFG-64: keeps an entry without a snapshot unknown and does not call the listener', async () => {
    const { pipeline, transport, errors, localReads } = makePipeline();
    const connectionError = new NacosConnectionError('down');
    transport.autoRespond = () => {
      throw connectionError;
    };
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

    assert.deepStrictEqual(received, []);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0], connectionError);
    assert.deepStrictEqual(localReads, []);
    assert.strictEqual(filterCalls, 0);
    const entry = entriesOf(pipeline).get('d@@g');
    assert(entry, 'expected the entry to stay active');
    assert.strictEqual(entry.record, null);
    assert.strictEqual(entry.listeners.length, 1);
    assert.strictEqual(entry.listeners[0].removed, false);
    assert.deepStrictEqual(
      transport.autoRequests.map((request) => request.type),
      ['ConfigQueryRequest'],
    );
  });

  it('CFG-65: ignores the snapshot and reports NacosAuthError on 403', async () => {
    const { pipeline, transport, snapshot, errors, localReads } = makePipeline();
    await snapshot.save('g/d', 'stale');
    transport.autoRespond = () => ({ resultCode: 403, errorCode: 403, message: 'no' });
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

    assert.deepStrictEqual(received, []);
    assert.strictEqual(errors.length, 1);
    assert(errors[0] instanceof NacosAuthError, 'expected NacosAuthError');
    assert.deepStrictEqual(localReads, []);
    assert.strictEqual(snapshot.snapshots.get('g/d'), 'stale');
    assert.strictEqual(filterCalls, 0);
    const entry = entriesOf(pipeline).get('d@@g');
    assert(entry, 'expected the entry to stay active');
    assert.strictEqual(entry.record, null);
    assert.deepStrictEqual(
      transport.autoRequests.map((request) => request.type),
      ['ConfigQueryRequest'],
    );
  });

  it('CFG-66: delivers failover content without querying on 403', async () => {
    const { pipeline, transport, snapshot, errors, localReads } = makePipeline();
    snapshot.setFailover('g/d', 'F');
    transport.autoRespond = () => ({ resultCode: 403, errorCode: 403, message: 'no' });
    const filterCalls: Array<{ source?: string; content: string }> = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterCalls.push({ source: ctx.source, content: ctx.content });
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['F']);
    assert.deepStrictEqual(filterCalls, [{ source: 'failover', content: 'F' }]);
    assert.deepStrictEqual(localReads, [
      { dataId: 'd', group: 'g', namespace: 'public', source: 'failover' },
    ]);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-51: delivers null once when the server confirms the config is missing', async () => {
    const { pipeline, transport, snapshot, errors, localReads } = makePipeline();
    transport.autoRespond = respondByRequest({
      resultCode: 500,
      errorCode: 300,
      message: 'not exist',
    });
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

    assert.deepStrictEqual(received, [null]);
    assert.strictEqual(filterCalls, 0);
    assert.deepStrictEqual(localReads, []);
    assert.deepStrictEqual(errors, []);
    const entry = entriesOf(pipeline).get('d@@g');
    assert(entry, 'expected the entry to exist');
    assert.deepStrictEqual(entry.record, { content: null, md5: '', source: 'server' });
    assert.strictEqual(snapshot.snapshots.has('g/d'), false);
    const listens = requestsOfType(transport, 'ConfigBatchListenRequest');
    assert.strictEqual(listens.length, 1);
    assert.strictEqual(listens[0].message.listen, true);
    assert.deepStrictEqual(listens[0].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: '' },
    ]);
  });

  it('CFG-67: treats empty content as a distinct value and runs filters', async () => {
    const { pipeline, transport, snapshot, errors, localReads } = makePipeline();
    transport.autoRespond = respondByRequest({ resultCode: 200, content: '' });
    const filterCalls: Array<{ source?: string; content: string }> = [];
    pipeline.addConfigFilter({
      name: 'capture',
      order: 1,
      onResponse: (ctx) => {
        filterCalls.push({ source: ctx.source, content: ctx.content });
      },
    });
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['']);
    assert.deepStrictEqual(filterCalls, [{ source: 'server', content: '' }]);
    assert.deepStrictEqual(localReads, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(snapshot.snapshots.get('g/d'), '');
    const entry = entriesOf(pipeline).get('d@@g');
    assert(entry, 'expected the entry to exist');
    assert.strictEqual(entry.record?.content, '');
    assert.strictEqual(entry.record?.md5, rawContentMd5(''));
    assert.notStrictEqual(entry.record?.md5, rawContentMd5(null));
  });

  it('CFG-50: delivers the current record to a new listener without a new read', async () => {
    const { pipeline, transport, errors } = makePipeline();
    transport.autoRespond = respondByRequest({ resultCode: 200, content: 'v' });
    const first: Array<string | null> = [];
    const second: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      first.push(content);
    });
    await flush();

    assert.deepStrictEqual(first, ['v']);
    assert.strictEqual(requestsOfType(transport, 'ConfigQueryRequest').length, 1);
    const listens = requestsOfType(transport, 'ConfigBatchListenRequest');
    assert.strictEqual(listens.length, 1);
    assert.strictEqual(listens[0].message.listen, true);
    assert.deepStrictEqual(listens[0].message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v') },
    ]);

    pipeline.subscribe('d', 'g', (content) => {
      second.push(content);
    });
    await flush();

    assert.deepStrictEqual(second, ['v']);
    assert.deepStrictEqual(first, ['v']);
    assert.strictEqual(requestsOfType(transport, 'ConfigQueryRequest').length, 1);
    assert.strictEqual(requestsOfType(transport, 'ConfigBatchListenRequest').length, 1);
    assert.deepStrictEqual(errors, []);
  });

  it('CFG-53: keeps add-listen and un-listen ordered through the serialized listen queue', async () => {
    const { pipeline, transport } = makePipeline();
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.requests[0].type, 'ConfigQueryRequest');
    transport.respond(0, { resultCode: 200, content: 'v' });
    await flush();

    assert.deepStrictEqual([...received], ['v']);
    assert.strictEqual(transport.requests.length, 2);
    const addListen = transport.requests[1];
    assert.strictEqual(addListen.type, 'ConfigBatchListenRequest');
    assert.strictEqual(addListen.message.listen, true);
    assert.deepStrictEqual(addListen.message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v') },
    ]);

    pipeline.unSubscribe('d', 'g');
    await flush();
    // The un-listen task queues behind the pending add-listen response.
    assert.strictEqual(transport.requests.length, 2);
    transport.respond(1, { resultCode: 200, changedConfigs: [] });
    await flush();

    assert.strictEqual(transport.requests.length, 3);
    const removeListen = transport.requests[2];
    assert.strictEqual(removeListen.type, 'ConfigBatchListenRequest');
    assert.strictEqual(removeListen.message.listen, false);
    assert.deepStrictEqual(removeListen.message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v') },
    ]);

    transport.respond(2, { resultCode: 200, changedConfigs: [] });
    await flush();

    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(transport.requests.length, 4);
    assert.strictEqual(transport.requests[3].type, 'ConfigQueryRequest');
    transport.respond(3, { resultCode: 200, content: 'v' });
    await flush();

    assert.strictEqual(transport.requests.length, 5);
    const readdListen = transport.requests[4];
    assert.strictEqual(readdListen.type, 'ConfigBatchListenRequest');
    assert.strictEqual(readdListen.message.listen, true);
    assert.deepStrictEqual(readdListen.message.configListenContexts, [
      { dataId: 'd', group: 'g', tenant: 'public', md5: rawContentMd5('v') },
    ]);
    assert.deepStrictEqual([...received], ['v', 'v']);
  });

  it('ignores subscribe after close without requests, listeners, callbacks or timers', async () => {
    const { pipeline, transport, clock, errors } = makePipeline();
    pipeline.close();
    const timersBefore = clock.timers.length;
    const received: Array<string | null> = [];

    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.strictEqual(clock.timers.length, timersBefore);
    assert.strictEqual(entriesOf(pipeline).size, 0);
  });

  it('CFG-50 lifecycle: unsubscribe before seeding drops the query result', async () => {
    const { pipeline, transport, errors } = makePipeline();
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(transport.requests[0].type, 'ConfigQueryRequest');

    pipeline.unSubscribe('d', 'g');
    await flush();
    assert.strictEqual(transport.requests.length, 2);
    assert.strictEqual(transport.requests[1].type, 'ConfigBatchListenRequest');
    assert.strictEqual(transport.requests[1].message.listen, false);
    assert.strictEqual(transport.requests[1].message.configListenContexts[0].md5, '');

    transport.respond(0, { resultCode: 200, content: 'late' });
    await flush();
    transport.respond(1, { resultCode: 200, changedConfigs: [] });
    await flush();

    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(entriesOf(pipeline).size, 0);
    const addListens = transport.requests.filter(
      (request) => request.type === 'ConfigBatchListenRequest' && request.message.listen === true,
    );
    assert.strictEqual(addListens.length, 0);
  });
});
