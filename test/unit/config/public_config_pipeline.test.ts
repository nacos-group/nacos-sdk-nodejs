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
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mm from 'mm';
import {
  NacosConfigClient,
  NacosConnectionError,
  NacosErrorCode,
  NacosUnsupportedError,
} from '../../../packages/client/src';
import type { ConfigFilter, ConfigFilterContext } from '../../../packages/client/src';
import { DataClient } from '../../../packages/client/src/config/client';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';

interface FakeTransport {
  request(message: unknown, type: string): Promise<unknown>;
  isConnected(): boolean;
  getServerPushHandler(type: string): ((request: unknown, epoch?: number) => unknown) | undefined;
}

interface LocalReadEvent {
  dataId: string;
  group: string;
  namespace: string;
  source: string;
}

function dataClientOf(client: NacosConfigClient): any {
  return (client as any)._client;
}

function transportOf(client: NacosConfigClient): FakeTransport {
  return dataClientOf(client)._grpcTransportClient as FakeTransport;
}

async function makeTempCacheDir(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-public-pipeline-'));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function createGrpcClient(cacheDir: string): Promise<NacosConfigClient> {
  mm(RpcClient.prototype, 'connect', async () => {});
  const client = new NacosConfigClient({
    serverAddr: '127.0.0.1:8848',
    transport: 'grpc',
    cacheDir,
  });
  client.on('error', () => {
    /* failures are asserted through explicit events in each test */
  });
  await client.ready();
  return client;
}

describe('public config client pipeline wiring', () => {
  afterEach(mm.restore);

  it('forwards localRead events when a local failover file is served', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const dataClient = dataClientOf(client);
      const key = dataClient._getSnapshotKey('local-data-id', 'DEFAULT_GROUP');
      const failoverFile = path.join(cacheDir, 'failover', key);
      await fs.mkdir(path.dirname(failoverFile), { recursive: true });
      await fs.writeFile(failoverFile, 'emergency=value');
      const localReads: LocalReadEvent[] = [];
      client.on('localRead', (info: LocalReadEvent) => {
        localReads.push(info);
      });

      const content = await client.getConfig('local-data-id', 'DEFAULT_GROUP');

      assert.strictEqual(content, 'emergency=value');
      assert.deepStrictEqual(localReads, [
        {
          dataId: 'local-data-id',
          group: 'DEFAULT_GROUP',
          namespace: 'public',
          source: 'failover',
        },
      ]);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('delivers server pushes through the pipeline to subscribers', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const transport = transportOf(client);
      let serverContent = 'initial';
      mm(transport, 'request', async (_message: unknown, type: string) => {
        if (type === 'ConfigQueryRequest') {
          return { resultCode: 200, content: serverContent };
        }
        if (type === 'ConfigBatchListenRequest') {
          return { resultCode: 200, changedConfigs: [] };
        }
        throw new Error(`unexpected request ${type}`);
      });
      mm(transport, 'isConnected', () => true);

      const deliveries: Array<string | null> = [];
      let resolveFirst!: (value: string | null) => void;
      let resolveSecond!: (value: string | null) => void;
      const first = new Promise<string | null>((resolve) => {
        resolveFirst = resolve;
      });
      const second = new Promise<string | null>((resolve) => {
        resolveSecond = resolve;
      });
      client.subscribe({ dataId: 'push-data-id', group: 'DEFAULT_GROUP' }, (content) => {
        deliveries.push(content);
        if (deliveries.length === 1) resolveFirst(content);
        if (deliveries.length === 2) resolveSecond(content);
      });
      assert.strictEqual(await first, 'initial');

      serverContent = 'updated';
      const handler = transport.getServerPushHandler('ConfigChangeNotifyRequest');
      assert(handler, 'expected the pipeline to register a push handler');
      await handler({ dataId: 'push-data-id', group: 'DEFAULT_GROUP', tenant: '' });

      assert.strictEqual(await second, 'updated');
      assert.deepStrictEqual(deliveries, ['initial', 'updated']);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('CFG-72: does not forward a stale-epoch push as public configChanged', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const dataClient = dataClientOf(client);
      const transport = transportOf(client);
      const events: Array<{ dataId: string; group: string; tenant?: string }> = [];
      client.on('configChanged', (evt) => events.push(evt));
      const handler = transport.getServerPushHandler('ConfigChangeNotifyRequest');
      assert(handler, 'expected the config proxy to register a push handler');
      const currentEpoch = dataClient._grpcConnection.epoch;

      const staleAck = (await handler(
        { dataId: 'push-data-id', group: 'DEFAULT_GROUP' },
        currentEpoch + 1,
      )) as { resultCode?: number };
      assert.strictEqual(staleAck.resultCode, 200);
      assert.deepStrictEqual(events, []);

      const currentAck = (await handler(
        { dataId: 'push-data-id', group: 'DEFAULT_GROUP' },
        currentEpoch,
      )) as { resultCode?: number };
      assert.strictEqual(currentAck.resultCode, 200);
      assert.deepStrictEqual(events, [
        { dataId: 'push-data-id', group: 'DEFAULT_GROUP', tenant: 'public' },
      ]);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('LC-06 / CFG-75: does not forward configChanged from a captured push handler after close', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const dataClient = dataClientOf(client);
      const transport = transportOf(client);
      const handler = transport.getServerPushHandler('ConfigChangeNotifyRequest');
      assert(handler, 'expected the config proxy to register a push handler');
      const currentEpoch = dataClient._grpcConnection.epoch;
      const events: Array<{ dataId: string; group: string; tenant?: string }> = [];
      client.on('configChanged', (evt) => events.push(evt));

      client.close();
      const ack = (await handler(
        { dataId: 'push-data-id', group: 'DEFAULT_GROUP' },
        currentEpoch,
      )) as { resultCode?: number };

      assert.strictEqual(ack.resultCode, 200);
      assert.deepStrictEqual(events, []);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('applies addConfigFilter to gRPC publish and get while ignoring duplicate names', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const transport = transportOf(client);
      const publishedRequests: Array<{
        content?: string;
        additionMap?: Record<string, string>;
      }> = [];
      let serverContent = '';
      mm(transport, 'request', async (message: unknown, type: string) => {
        if (type === 'ConfigPublishRequest') {
          const request = message as { content?: string; additionMap?: Record<string, string> };
          publishedRequests.push(request);
          serverContent = request.content ?? '';
          return { resultCode: 200 };
        }
        if (type === 'ConfigQueryRequest') {
          return { resultCode: 200, content: serverContent };
        }
        if (type === 'ConfigBatchListenRequest') {
          return { resultCode: 200, changedConfigs: [] };
        }
        throw new Error(`unexpected request ${type}`);
      });
      mm(transport, 'isConnected', () => true);

      client.addConfigFilter({
        name: 'wrap',
        order: 1,
        onPublish: (ctx: ConfigFilterContext) => {
          ctx.content = `P|${ctx.content}`;
        },
        onResponse: (ctx: ConfigFilterContext) => {
          ctx.content = `R|${ctx.content}`;
        },
      });
      client.addConfigFilter({
        name: 'wrap',
        order: 0,
        onPublish: (ctx: ConfigFilterContext) => {
          ctx.content = `${ctx.content}|DUPLICATE`;
        },
      });

      const published = await client.publishSingle('filter-data-id', 'DEFAULT_GROUP', 'raw', {
        type: 'yaml',
      });

      assert.strictEqual(published, true);
      assert.strictEqual(publishedRequests.length, 1);
      assert.strictEqual(publishedRequests[0].content, 'P|raw');
      assert.strictEqual(publishedRequests[0].additionMap?.type, 'yaml');
      assert.strictEqual(await client.getConfig('filter-data-id', 'DEFAULT_GROUP'), 'R|P|raw');
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('rejects addConfigFilter on the HTTP transport for DataClient and public client', async () => {
    const cacheDir = await makeTempCacheDir();
    const filter: ConfigFilter = { name: 'noop', order: 1 };
    const dataClient = new DataClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'http',
      cacheDir,
    });
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'http',
      cacheDir,
    });
    try {
      assert.throws(
        () => dataClient.addConfigFilter(filter),
        (error: unknown) =>
          error instanceof NacosUnsupportedError &&
          /addConfigFilter is only supported on the gRPC transport/.test(error.message),
      );
      assert.throws(
        () => client.addConfigFilter(filter),
        (error: unknown) => error instanceof NacosUnsupportedError,
      );
    } finally {
      dataClient.close();
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('ERR-04: rejects legacy config APIs on the gRPC transport', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const calls: Array<[string, (target: any) => Promise<unknown>]> = [
        ['getCurrentUnit', (target) => target.getCurrentUnit()],
        ['getAllUnits', (target) => target.getAllUnits()],
        ['getConfigs', (target) => target.getConfigs()],
        [
          'publishToAllUnit',
          (target) => target.publishToAllUnit('data-id', 'DEFAULT_GROUP', 'value'),
        ],
        ['removeToAllUnit', (target) => target.removeToAllUnit('data-id', 'DEFAULT_GROUP')],
        ['batchGetConfig', (target) => target.batchGetConfig(['data-id'], 'DEFAULT_GROUP')],
        ['batchQuery', (target) => target.batchQuery(['data-id'], 'DEFAULT_GROUP')],
        [
          'publishAggr',
          (target) => target.publishAggr('data-id', 'DEFAULT_GROUP', 'datum', 'value'),
        ],
        ['removeAggr', (target) => target.removeAggr('data-id', 'DEFAULT_GROUP', 'datum')],
      ];
      const dataClient = dataClientOf(client);
      const targets: Array<{ name: string; target: any }> = [
        { name: 'public', target: client },
        { name: 'DataClient', target: dataClient },
      ];
      for (const { name, target } of targets) {
        for (const [method, invoke] of calls) {
          await assert.rejects(
            () => invoke(target),
            (error: unknown) =>
              error instanceof NacosUnsupportedError &&
              error.code === NacosErrorCode.UNSUPPORTED &&
              error.message.includes(method),
            `${name}.${method} must reject with NacosUnsupportedError`,
          );
        }
      }
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('closes filters once and aborts a running filter signal on close', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const transport = transportOf(client);
      mm(transport, 'request', async (_message: unknown, type: string) => {
        if (type === 'ConfigQueryRequest') {
          return { resultCode: 200, content: 'value' };
        }
        if (type === 'ConfigBatchListenRequest') {
          return { resultCode: 200, changedConfigs: [] };
        }
        throw new Error(`unexpected request ${type}`);
      });
      mm(transport, 'isConnected', () => true);

      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
      });
      let closeCalls = 0;
      let aborted = false;
      client.addConfigFilter({
        name: 'blocking',
        order: 1,
        onResponse: (ctx: ConfigFilterContext) => {
          started();
          return new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              aborted = true;
              resolve();
              return;
            }
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              resolve();
            });
          });
        },
        close: () => {
          closeCalls += 1;
        },
      });

      const pending = client.getConfig('close-data-id', 'DEFAULT_GROUP');
      await startedPromise;
      client.close();
      client.close();
      await assert.rejects(pending, NacosConnectionError);
      assert.strictEqual(aborted, true);
      assert.strictEqual(closeCalls, 1);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('ignores subscribe after close for the public client and DataClient', async () => {
    const cacheDir = await makeTempCacheDir();
    const client = await createGrpcClient(cacheDir);
    try {
      const dataClient = dataClientOf(client);
      const transport = transportOf(client);
      const pipeline = dataClient._pipeline;
      client.close();

      const requests: string[] = [];
      mm(transport, 'request', async (_message: unknown, type: string) => {
        requests.push(type);
        return { resultCode: 200, content: 'unexpected' };
      });
      mm(transport, 'isConnected', () => true);
      const deliveries: Array<string | null> = [];
      const listener = (content: string | null): void => {
        deliveries.push(content);
      };

      assert.strictEqual(
        client.subscribe({ dataId: 'closed-data-id', group: 'DEFAULT_GROUP' }, listener),
        client,
      );
      assert.strictEqual(
        dataClient.subscribe({ dataId: 'closed-direct-id', group: 'DEFAULT_GROUP' }, listener),
        dataClient,
      );
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepStrictEqual(deliveries, [], 'a post-close subscribe delivers nothing');
      assert.deepStrictEqual(requests, [], 'no transport request after close');
      assert.strictEqual(pipeline._entries.size, 0, 'no subscription record after close');
      assert.strictEqual(pipeline._periodicTimer, null, 'no periodic timer after close');
      assert.strictEqual(pipeline._fullSyncTimer, null, 'no full sync timer after close');
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  const allUnitCases = [
    {
      name: 'publishToAllUnit',
      workerMethod: 'publishSingle',
      args: ['data-id', 'DEFAULT_GROUP', 'value'],
    },
    {
      name: 'removeToAllUnit',
      workerMethod: 'remove',
      args: ['data-id', 'DEFAULT_GROUP'],
    },
  ] as const;

  for (const testCase of allUnitCases) {
    it(`HTTP-02: ${testCase.name} waits for every unit write before resolving`, async () => {
      const cacheDir = await makeTempCacheDir();
      const dataClient = new DataClient({
        serverAddr: '127.0.0.1:8848',
        transport: 'http',
        cacheDir,
      });
      try {
        const gates = new Map<string, ReturnType<typeof deferred<boolean>>>();
        const started: string[] = [];
        mm(dataClient as any, 'getAllUnits', async () => ['unit-a', 'unit-b']);
        mm(dataClient as any, 'getClient', (options: { unit?: string }) => ({
          [testCase.workerMethod]: () => {
            const unit = options.unit as string;
            started.push(unit);
            const gate = deferred<boolean>();
            gates.set(unit, gate);
            return gate.promise;
          },
        }));

        let settled = false;
        const run = (dataClient as any)[testCase.name].bind(dataClient);
        const result = run(...testCase.args).then((value: boolean) => {
          settled = true;
          return value;
        });
        await flushAsync();
        assert.deepStrictEqual(started.sort(), ['unit-a', 'unit-b']);
        assert.strictEqual(settled, false, `${testCase.name} must wait for unit writes`);

        gates.get('unit-a')!.resolve(true);
        await flushAsync();
        assert.strictEqual(settled, false, `${testCase.name} must wait for the remaining unit`);

        gates.get('unit-b')!.resolve(true);
        assert.strictEqual(await result, true);
      } finally {
        dataClient.close();
        await fs.rm(cacheDir, { recursive: true, force: true });
      }
    });

    it(`HTTP-02: ${testCase.name} waits for all units to settle before rejecting`, async () => {
      const cacheDir = await makeTempCacheDir();
      const dataClient = new DataClient({
        serverAddr: '127.0.0.1:8848',
        transport: 'http',
        cacheDir,
      });
      try {
        const failure = new Error('unit write failed');
        const gates = new Map<string, ReturnType<typeof deferred<boolean>>>();
        mm(dataClient as any, 'getAllUnits', async () => ['unit-a', 'unit-b']);
        mm(dataClient as any, 'getClient', (options: { unit?: string }) => ({
          [testCase.workerMethod]: () => {
            const unit = options.unit as string;
            const gate = deferred<boolean>();
            gates.set(unit, gate);
            return gate.promise;
          },
        }));

        let outcome: boolean | Error | undefined;
        const run = (dataClient as any)[testCase.name].bind(dataClient);
        const result = run(...testCase.args).then(
          (value: boolean) => {
            outcome = value;
          },
          (error: Error) => {
            outcome = error;
          },
        );
        await flushAsync();
        gates.get('unit-a')!.reject(failure);
        await flushAsync();
        assert.strictEqual(outcome, undefined, `${testCase.name} must wait for the remaining unit`);

        gates.get('unit-b')!.resolve(true);
        await result;
        assert.strictEqual(outcome, failure);
      } finally {
        dataClient.close();
        await fs.rm(cacheDir, { recursive: true, force: true });
      }
    });
  }

  it('exports ConfigFilter types and the LISTENER_BLOCKED error code', () => {
    assert.strictEqual(NacosErrorCode.LISTENER_BLOCKED, 'NACOS_LISTENER_BLOCKED');
    const readContent = (context: ConfigFilterContext): string => context.content;
    const filter: ConfigFilter = {
      name: 'compile-check',
      order: 1,
      onResponse: (context: ConfigFilterContext) => {
        readContent(context);
      },
    };
    assert.strictEqual(filter.name, 'compile-check');
  });
});
