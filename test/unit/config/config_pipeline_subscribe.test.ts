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
  onLocalRead?: (info: LocalReadInfo) => void;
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
    onLocalRead: options.onLocalRead ?? ((info) => localReads.push(info)),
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

  it('CFG-78: reports a throwing localRead observer without blocking snapshot seed delivery', async () => {
    const observerFailure = new Error('localRead observer failed');
    const { pipeline, transport, snapshot, errors } = makePipeline({
      onLocalRead: () => {
        throw observerFailure;
      },
    });
    await snapshot.save('g/d', 'cached');
    const connectionError = new NacosConnectionError('down');
    transport.autoRespond = () => {
      throw connectionError;
    };
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['cached']);
    assert.deepStrictEqual(errors, [connectionError, observerFailure]);
  });

  it('CFG-78: reports a throwing localRead observer without blocking failover seed delivery', async () => {
    const observerFailure = new Error('localRead observer failed');
    const { pipeline, snapshot, errors } = makePipeline({
      onLocalRead: () => {
        throw observerFailure;
      },
    });
    snapshot.setFailover('g/d', 'F');
    const received: Array<string | null> = [];
    pipeline.subscribe('d', 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['F']);
    assert.deepStrictEqual(errors, [observerFailure]);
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

  it('CFG-53: a pending listen for one key does not block another key and keeps per-key order', async () => {
    const { pipeline, transport, errors } = makePipeline();
    const aFirst: Array<string | null> = [];
    const aSecond: Array<string | null> = [];
    const bReceived: Array<string | null> = [];

    pipeline.subscribe('a', 'g', (content) => {
      aFirst.push(content);
    });
    await flush();
    transport.respond(0, { resultCode: 200, content: 'va' });
    await flush();
    const aListenIndex = transport.requests.findIndex(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        !request.settled &&
        request.message.configListenContexts[0].dataId === 'a',
    );
    assert(aListenIndex >= 0, 'expected a listen for key a to be pending');

    pipeline.subscribe('b', 'g', (content) => {
      bReceived.push(content);
    });
    await flush();
    const bQueryIndex = transport.requests.findIndex(
      (request) => !request.settled && request.type === 'ConfigQueryRequest',
    );
    assert(bQueryIndex >= 0, 'key b query must not wait for key a listen');
    transport.respond(bQueryIndex, { resultCode: 200, content: 'vb' });
    await flush();
    const bListenIndex = transport.requests.findIndex(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        !request.settled &&
        request.message.configListenContexts[0].dataId === 'b' &&
        request.message.listen === true,
    );
    assert(bListenIndex >= 0, 'key b listen must not wait for key a listen');
    assert.deepStrictEqual(bReceived, ['vb']);
    assert.strictEqual(transport.requests[aListenIndex].settled, false);

    pipeline.unSubscribe('b', 'g');
    await flush();
    let bUnlistenIndex = transport.requests.findIndex(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        request.message.configListenContexts[0].dataId === 'b' &&
        request.message.listen === false,
    );
    assert.strictEqual(bUnlistenIndex, -1, 'b un-listen waits for its own pending listen');
    transport.respond(bListenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    bUnlistenIndex = transport.requests.findIndex(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        !request.settled &&
        request.message.configListenContexts[0].dataId === 'b' &&
        request.message.listen === false,
    );
    assert(bUnlistenIndex >= 0, 'key b un-listen completes while key a listen is pending');
    transport.respond(bUnlistenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    assert.strictEqual(transport.requests[aListenIndex].settled, false);

    pipeline.unSubscribe('a', 'g');
    await flush();
    pipeline.subscribe('a', 'g', (content) => {
      aSecond.push(content);
    });
    await flush();
    const reseedQueryIndex = transport.requests.findIndex(
      (request) => !request.settled && request.type === 'ConfigQueryRequest',
    );
    assert(reseedQueryIndex >= 0, 'resubscribe for a seeds the new entry');
    transport.respond(reseedQueryIndex, { resultCode: 200, content: 'va2' });
    await flush();
    assert.deepStrictEqual(aSecond, ['va2']);
    let aListenRequests = transport.requests.filter(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        request.message.configListenContexts[0].dataId === 'a',
    );
    assert.deepStrictEqual(
      aListenRequests.map((request) => [request.message.listen, request.settled]),
      [[true, false]],
      'a un-listen and resubscribe listen wait behind the pending a listen',
    );

    transport.respond(aListenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    const aUnlistenIndex = transport.requests.findIndex(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        !request.settled &&
        request.message.configListenContexts[0].dataId === 'a' &&
        request.message.listen === false,
    );
    assert(aUnlistenIndex >= 0, 'a un-listen runs after the pending a listen settles');
    aListenRequests = transport.requests.filter(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        request.message.configListenContexts[0].dataId === 'a',
    );
    assert.deepStrictEqual(
      aListenRequests.map((request) => [request.message.listen, request.settled]),
      [
        [true, true],
        [false, false],
      ],
      'a resubscribe listen must wait for the a un-listen',
    );

    transport.respond(aUnlistenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();
    const aRelistenIndex = transport.requests.findIndex(
      (request) =>
        request.type === 'ConfigBatchListenRequest' &&
        !request.settled &&
        request.message.configListenContexts[0].dataId === 'a' &&
        request.message.listen === true,
    );
    assert(aRelistenIndex >= 0, 'a resubscribe listen runs after the a un-listen settles');
    assert.deepStrictEqual(transport.requests[aRelistenIndex].message.configListenContexts, [
      { dataId: 'a', group: 'g', tenant: 'public', md5: rawContentMd5('va2') },
    ]);
    transport.respond(aRelistenIndex, { resultCode: 200, changedConfigs: [] });
    await flush();

    const listenFlagsFor = (dataId: string) =>
      transport.requests
        .filter(
          (request) =>
            request.type === 'ConfigBatchListenRequest' &&
            request.message.configListenContexts.length === 1 &&
            request.message.configListenContexts[0].dataId === dataId,
        )
        .map((request) => [request.message.listen, request.settled]);
    assert.deepStrictEqual(listenFlagsFor('b'), [
      [true, true],
      [false, true],
    ]);
    assert.deepStrictEqual(listenFlagsFor('a'), [
      [true, true],
      [false, true],
      [true, true],
    ]);
    assert.deepStrictEqual(aFirst, ['va']);
    assert.deepStrictEqual(aSecond, ['va2']);
    assert.deepStrictEqual(bReceived, ['vb']);
    assert.deepStrictEqual(errors, []);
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
