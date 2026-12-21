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
import { ConfigFilter } from '../../../packages/client/src/config/config_filter';
import {
  ConfigPipeline,
  LocalReadInfo,
  rawContentMd5,
} from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import {
  decodeSnapshotRecord,
  encodeSnapshotRecord,
} from '../../../packages/client/src/config/snapshot_record';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';
import { ControlledConfigTransport } from '../../support/config_controlled_transport';
import { FakeClock, flush } from '../../support/fake_clock';
import { MemorySnapshot } from '../../support/memory_snapshot';

const noop = { info() {}, warn() {}, error() {} };

interface FixtureOptions {
  transport?: ControlledConfigTransport;
  snapshot?: MemorySnapshot;
  proxy?: GrpcConfigProxy;
  namespace?: string;
  snapshotKey?: (dataId: string, group: string) => string;
  clock?: FakeClock;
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
    onLocalRead: (info) => localReads.push(info),
    logger: noop,
    timers: clock,
  });
  return { transport, snapshot, proxy, clock, errors, localReads, pipeline };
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
    assert.strictEqual(
      snapshot.snapshots.get('g/d'),
      encodeSnapshotRecord({ content: 'S', encryptedDataKey: 'edk-1' }),
    );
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
    const stored = first.snapshot.snapshots.get('g/d');
    assert(stored !== undefined);
    assert.strictEqual(decodeSnapshotRecord(stored).content, 'raw');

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
