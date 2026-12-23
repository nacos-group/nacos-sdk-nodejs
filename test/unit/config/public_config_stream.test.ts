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
import {
  ControlledGrpcNetwork,
  ControlledGrpcStream,
  createPublicConfigClient,
  rawPayload,
} from '../../support/controlled_grpc_network';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const DATA_ID = 'push-data-id';
const GROUP = 'DEFAULT_GROUP';
const TENANT = 'public';
const KEY = `${DATA_ID}@@${GROUP}`;

async function waitUntil(check: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

async function flushDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
}

function ackWrites(
  network: ControlledGrpcNetwork,
  stream: ControlledGrpcStream,
): Array<{ type: string; body: any }> {
  return network.decodedWrites(stream).filter((item) => item.type !== 'ConnectionSetupRequest');
}

function createServer() {
  const configs = new Map<string, string>();
  const requests: Array<{ type: string; body: any; connection: number }> = [];
  const network = new ControlledGrpcNetwork((request, target) => {
    requests.push({ type: request.type, body: request.body, connection: target.index });
    if (request.type === 'ConfigQueryRequest') {
      const content = configs.get(`${request.body.dataId}@@${request.body.group}`);
      if (content === undefined) {
        return rawPayload('ConfigQueryResponse', {
          requestId: request.body.requestId,
          resultCode: 500,
          errorCode: 300,
          message: 'config data not exist',
        });
      }
      return rawPayload('ConfigQueryResponse', {
        requestId: request.body.requestId,
        resultCode: 200,
        content,
      });
    }
    if (request.type === 'ConfigBatchListenRequest') {
      return rawPayload('ConfigChangeBatchListenResponse', {
        requestId: request.body.requestId,
        resultCode: 200,
        changedConfigs: [],
      });
    }
    return rawPayload('ErrorResponse', {
      requestId: request.body.requestId,
      resultCode: 500,
      errorCode: 500,
      message: `unexpected request ${request.type}`,
    });
  });
  return { network, configs, requests };
}

async function setup() {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-public-config-stream-'));
  const server = createServer();
  const harness = await createPublicConfigClient(server.network, logger, { cacheDir });
  return { ...harness, ...server, cacheDir };
}

describe('public config push ACK stream', () => {
  it('CFG-72: writes one encoded ACK on the originating stream for a normal push', async () => {
    const env = await setup();
    const { client, network, configs, requests } = env;
    try {
      configs.set(KEY, 'initial');
      const events: Array<{ dataId: string; group: string; tenant?: string }> = [];
      client.on('configChanged', (evt) => events.push(evt));
      const deliveries: Array<string | null> = [];
      client.subscribe({ dataId: DATA_ID, group: GROUP }, (content) => deliveries.push(content));
      await waitUntil(() => deliveries.length === 1);
      await waitUntil(() =>
        requests.some((item) => item.type === 'ConfigBatchListenRequest' && item.body.listen),
      );

      const stream = network.connections[0].channel.stream;
      const before = ackWrites(network, stream).length;
      configs.set(KEY, 'updated');
      stream.emit(
        'data',
        rawPayload('ConfigChangeNotifyRequest', {
          requestId: 'req-normal',
          dataId: DATA_ID,
          group: GROUP,
          tenant: TENANT,
        }),
      );

      await waitUntil(() => ackWrites(network, stream).length === before + 1);
      await waitUntil(() => deliveries.length === 2);
      assert.deepStrictEqual(ackWrites(network, stream).slice(before), [
        {
          type: 'ConfigChangeNotifyResponse',
          body: { requestId: 'req-normal', resultCode: 200, errorCode: 0, message: 'success' },
        },
      ]);
      assert.deepStrictEqual(deliveries, ['initial', 'updated']);
      assert.deepStrictEqual(events, [{ dataId: DATA_ID, group: GROUP, tenant: TENANT }]);
      assert.strictEqual(network.connections.length, 1);
      assert.strictEqual(network.connections[0].channel.stream, stream);
      assert.strictEqual(requests.filter((item) => item.type === 'ConfigQueryRequest').length, 2);
    } finally {
      client.close();
      await fs.rm(env.cacheDir, { recursive: true, force: true });
    }
  });

  it('CFG-72: still ACKs and delivers when a public configChanged observer throws', async () => {
    const env = await setup();
    const { client, network, configs, requests } = env;
    try {
      configs.set(KEY, 'initial');
      const errors: unknown[] = [];
      const observerFailure = new Error('public configChanged observer failed');
      client.on('error', (error) => errors.push(error));
      client.on('configChanged', () => {
        throw observerFailure;
      });
      const deliveries: Array<string | null> = [];
      client.subscribe({ dataId: DATA_ID, group: GROUP }, (content) => deliveries.push(content));
      await waitUntil(() => deliveries.length === 1);
      await waitUntil(() =>
        requests.some((item) => item.type === 'ConfigBatchListenRequest' && item.body.listen),
      );

      const stream = network.connections[0].channel.stream;
      const before = ackWrites(network, stream).length;
      configs.set(KEY, 'updated');
      stream.emit(
        'data',
        rawPayload('ConfigChangeNotifyRequest', {
          requestId: 'req-observer-error',
          dataId: DATA_ID,
          group: GROUP,
          tenant: TENANT,
        }),
      );

      await waitUntil(() => ackWrites(network, stream).length === before + 1);
      await waitUntil(() => errors.includes(observerFailure));
      await waitUntil(() => deliveries.length === 2);
      assert.deepStrictEqual(ackWrites(network, stream).slice(before), [
        {
          type: 'ConfigChangeNotifyResponse',
          body: {
            requestId: 'req-observer-error',
            resultCode: 200,
            errorCode: 0,
            message: 'success',
          },
        },
      ]);
      assert.deepStrictEqual(deliveries, ['initial', 'updated']);
      assert(errors.includes(observerFailure), 'the observer failure is reported publicly');
    } finally {
      client.close();
      await fs.rm(env.cacheDir, { recursive: true, force: true });
    }
  });

  it('CFG-72: ACKs an unsubscribed config push without querying or delivering it', async () => {
    const env = await setup();
    const { client, network, configs, requests } = env;
    try {
      configs.set(KEY, 'initial');
      const deliveries: Array<string | null> = [];
      const listener = (content: string | null) => deliveries.push(content);
      client.subscribe({ dataId: DATA_ID, group: GROUP }, listener);
      await waitUntil(() => deliveries.length === 1);
      await waitUntil(() =>
        requests.some((item) => item.type === 'ConfigBatchListenRequest' && item.body.listen),
      );

      client.unSubscribe({ dataId: DATA_ID, group: GROUP }, listener);
      await waitUntil(() =>
        requests.some(
          (item) =>
            item.type === 'ConfigBatchListenRequest' &&
            item.body.listen === false &&
            item.body.configListenContexts?.[0]?.dataId === DATA_ID,
        ),
      );
      const stream = network.connections[0].channel.stream;
      const before = ackWrites(network, stream).length;
      const queriesBefore = requests.filter((item) => item.type === 'ConfigQueryRequest').length;
      configs.set(KEY, 'updated');
      stream.emit(
        'data',
        rawPayload('ConfigChangeNotifyRequest', {
          requestId: 'req-unsubscribed',
          dataId: DATA_ID,
          group: GROUP,
          tenant: TENANT,
        }),
      );

      await waitUntil(() => ackWrites(network, stream).length === before + 1);
      await flushDispatch();
      assert.deepStrictEqual(ackWrites(network, stream).slice(before), [
        {
          type: 'ConfigChangeNotifyResponse',
          body: {
            requestId: 'req-unsubscribed',
            resultCode: 200,
            errorCode: 0,
            message: 'success',
          },
        },
      ]);
      assert.deepStrictEqual(deliveries, ['initial']);
      assert.strictEqual(
        requests.filter((item) => item.type === 'ConfigQueryRequest').length,
        queriesBefore,
      );
    } finally {
      client.close();
      await fs.rm(env.cacheDir, { recursive: true, force: true });
    }
  });

  it('CFG-72: sends a stale-epoch ACK only to its writable origin stream, never a new or closed one', async () => {
    const env = await setup();
    const { client, connection, network, configs, requests } = env;
    try {
      configs.set(KEY, 'initial');
      const events: Array<{ dataId: string; group: string; tenant?: string }> = [];
      client.on('configChanged', (evt) => events.push(evt));
      const deliveries: Array<string | null> = [];
      client.subscribe({ dataId: DATA_ID, group: GROUP }, (content) => deliveries.push(content));
      await waitUntil(() => deliveries.length === 1);
      await waitUntil(() =>
        requests.some(
          (item) =>
            item.type === 'ConfigBatchListenRequest' && item.connection === 0 && item.body.listen,
        ),
      );

      const oldConnection = network.connections[0];
      const oldStream = oldConnection.channel.stream;
      const oldWritesBefore = ackWrites(network, oldStream).length;
      const originalClose = oldConnection.client.close.bind(oldConnection.client);
      let suppressClose = true;
      oldConnection.client.close = () => {
        if (!suppressClose) originalClose();
      };
      try {
        oldConnection.client.emit('disconnected', new Error('controlled reset'));
        await waitUntil(() => network.connections.length === 2 && connection.state === 'RUNNING');
        const newConnection = network.connections[1];
        const newStream = newConnection.channel.stream;
        await waitUntil(() =>
          requests.some(
            (item) =>
              item.type === 'ConfigBatchListenRequest' && item.connection === 1 && item.body.listen,
          ),
        );

        const queriesBefore = requests.filter((item) => item.type === 'ConfigQueryRequest').length;
        const eventsBefore = events.length;
        oldStream.emit(
          'data',
          rawPayload('ConfigChangeNotifyRequest', {
            requestId: 'req-stale',
            dataId: DATA_ID,
            group: GROUP,
            tenant: TENANT,
          }),
        );

        await waitUntil(() => ackWrites(network, oldStream).length === oldWritesBefore + 1);
        await flushDispatch();
        assert.deepStrictEqual(ackWrites(network, oldStream).slice(oldWritesBefore), [
          {
            type: 'ConfigChangeNotifyResponse',
            body: { requestId: 'req-stale', resultCode: 200, errorCode: 0, message: 'success' },
          },
        ]);
        assert.strictEqual(ackWrites(network, newStream).length, 0);
        assert.deepStrictEqual(deliveries, ['initial']);
        assert.strictEqual(events.length, eventsBefore);
        assert.strictEqual(
          requests.filter((item) => item.type === 'ConfigQueryRequest').length,
          queriesBefore,
        );

        oldStream.emit('end');
        oldStream.emit(
          'data',
          rawPayload('ConfigChangeNotifyRequest', {
            requestId: 'req-stale-after-end',
            dataId: DATA_ID,
            group: GROUP,
            tenant: TENANT,
          }),
        );
        await flushDispatch();
        assert.strictEqual(ackWrites(network, oldStream).length, oldWritesBefore + 1);
        assert.strictEqual(ackWrites(network, newStream).length, 0);
        assert.strictEqual(
          requests.filter((item) => item.type === 'ConfigQueryRequest').length,
          queriesBefore,
        );

        configs.set(KEY, 'after-reconnect');
        newStream.emit(
          'data',
          rawPayload('ConfigChangeNotifyRequest', {
            requestId: 'req-new',
            dataId: DATA_ID,
            group: GROUP,
            tenant: TENANT,
          }),
        );
        await waitUntil(() => ackWrites(network, newStream).length === 1);
        await waitUntil(() => deliveries.length === 2);
        assert.deepStrictEqual(ackWrites(network, newStream), [
          {
            type: 'ConfigChangeNotifyResponse',
            body: { requestId: 'req-new', resultCode: 200, errorCode: 0, message: 'success' },
          },
        ]);
        assert.strictEqual(ackWrites(network, oldStream).length, oldWritesBefore + 1);
        assert.deepStrictEqual(deliveries, ['initial', 'after-reconnect']);
        assert.strictEqual(events.length, eventsBefore + 1);
        assert.strictEqual(
          requests.filter((item) => item.type === 'ConfigQueryRequest').length,
          queriesBefore + 1,
        );
      } finally {
        oldConnection.client.close = originalClose;
        suppressClose = false;
        originalClose();
      }
    } finally {
      client.close();
      await fs.rm(env.cacheDir, { recursive: true, force: true });
    }
  });

  it('CFG-72: echoes requestId from a captured push handler after close without writes or events', async () => {
    const env = await setup();
    const { client, network, configs, requests } = env;
    try {
      configs.set(KEY, 'initial');
      const deliveries: Array<string | null> = [];
      client.subscribe({ dataId: DATA_ID, group: GROUP }, (content) => deliveries.push(content));
      await waitUntil(() => deliveries.length === 1);
      await waitUntil(() =>
        requests.some((item) => item.type === 'ConfigBatchListenRequest' && item.body.listen),
      );

      const connection = network.connections[0];
      const stream = connection.channel.stream;
      const captured = (connection.client as any).pushHandlers.get('ConfigChangeNotifyRequest');
      assert(captured, 'expected a bound push handler before close');
      const events: Array<{ dataId: string; group: string; tenant?: string }> = [];
      client.on('configChanged', (evt) => events.push(evt));
      const writesBefore = ackWrites(network, stream).length;
      const queriesBefore = requests.filter((item) => item.type === 'ConfigQueryRequest').length;

      client.close();
      const ack = await captured({
        requestId: 'req-captured',
        dataId: DATA_ID,
        group: GROUP,
        tenant: TENANT,
      });
      assert.deepStrictEqual(ack, {
        __type: 'ConfigChangeNotifyResponse',
        requestId: 'req-captured',
        resultCode: 200,
        message: 'success',
      });
      await flushDispatch();
      assert.strictEqual(ackWrites(network, stream).length, writesBefore);
      assert.deepStrictEqual(events, []);
      assert.strictEqual(
        requests.filter((item) => item.type === 'ConfigQueryRequest').length,
        queriesBefore,
      );

      stream.emit(
        'data',
        rawPayload('ConfigChangeNotifyRequest', {
          requestId: 'req-after-close',
          dataId: DATA_ID,
          group: GROUP,
          tenant: TENANT,
        }),
      );
      await flushDispatch();
      assert.strictEqual(ackWrites(network, stream).length, writesBefore);
      assert.deepStrictEqual(events, []);
      assert.strictEqual(
        requests.filter((item) => item.type === 'ConfigQueryRequest').length,
        queriesBefore,
      );
    } finally {
      client.close();
      await fs.rm(env.cacheDir, { recursive: true, force: true });
    }
  });
});
