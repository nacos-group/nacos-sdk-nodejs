/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import * as mm from 'mm';
import {
  NacosConfigClient,
  NacosConnectionError,
  NacosErrorCode,
} from '../../../packages/client/src';
import type { ConfigHttpClient, ConfigHttpResponse } from '../../../packages/client/src';
import { ClientWorker } from '../../../packages/client/src/config/client_worker';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { createDefaultConfiguration } from '../../support/config';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function snapshotKey(dataId: string, group: string): string {
  return path.join('config', 'CURRENT_UNIT', 'default_tenant', group, dataId);
}

type RequestFn = ConfigHttpClient['request'];

describe('LC-06 / LC-07: HTTP config client close lifecycle', () => {
  let cacheDir: string;
  let clients: NacosConfigClient[];
  let workers: ClientWorker[];

  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-http-config-close-'));
    clients = [];
    workers = [];
  });

  afterEach(async () => {
    for (const client of clients) {
      client.close();
    }
    for (const worker of workers) {
      worker.close();
    }
    mm.restore();
    await fs.rm(cacheDir, { recursive: true, force: true });
  });

  function createClient(
    request: RequestFn,
    extra: Record<string, unknown> = {},
  ): NacosConfigClient {
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      namespace: '',
      transport: 'http',
      cacheDir,
      requestTimeout: 5000,
      httpclient: { request },
      ...extra,
    } as any);
    clients.push(client);
    return client;
  }

  it('LC-06: rejects every HTTP config request after close with NacosConnectionError', async () => {
    const requests: string[] = [];
    const client = createClient(async () => {
      requests.push('request');
      return { status: 200, data: 'unexpected', headers: {} };
    });
    const errors: Error[] = [];
    client.on('error', (error: Error) => errors.push(error));
    await client.ready();

    client.close();
    client.close();

    const calls: Array<[string, () => Promise<unknown>]> = [
      ['getConfig', () => client.getConfig('data-id', 'group')],
      ['publishSingle', () => client.publishSingle('data-id', 'group', 'value')],
      ['publishConfigCas', () => client.publishConfigCas('data-id', 'group', 'value', 'md5')],
      ['remove', () => client.remove('data-id', 'group')],
      ['getCurrentUnit', () => client.getCurrentUnit()],
      ['getAllUnits', () => client.getAllUnits()],
      ['getConfigs', () => client.getConfigs()],
      ['batchGetConfig', () => client.batchGetConfig(['data-id'], 'group')],
      ['batchQuery', () => client.batchQuery(['data-id'], 'group')],
      ['publishAggr', () => client.publishAggr('data-id', 'group', 'datum', 'value')],
      ['removeAggr', () => client.removeAggr('data-id', 'group', 'datum')],
      ['publishToAllUnit', () => client.publishToAllUnit('data-id', 'group', 'value')],
      ['removeToAllUnit', () => client.removeToAllUnit('data-id', 'group')],
    ];
    for (const [label, call] of calls) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof NacosConnectionError, `${label} should reject connection error`);
        assert.strictEqual(error.code, NacosErrorCode.CONNECTION_UNAVAILABLE);
        return true;
      });
    }

    const httpAgent = (client as any)._client.httpAgent;
    await assert.rejects(httpAgent.request('/v1/cs/configs'), NacosConnectionError);

    const deliveries: Array<string | null> = [];
    const registration = { dataId: 'after-close-id', group: 'after-close-group' };
    assert.strictEqual(
      client.subscribe(registration, (content) => deliveries.push(content)),
      client,
    );
    assert.strictEqual(client.unSubscribe(registration), client);
    await flush();

    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(deliveries, []);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual((client as any)._client.clients.size, 0);
  });

  it('LC-06: close rejects an in-flight getConfig and drops the late response', async () => {
    const started = deferred<void>();
    const response = deferred<ConfigHttpResponse>();
    const requests: string[] = [];
    const client = createClient(async (_url, options) => {
      requests.push(options?.method || 'GET');
      started.resolve();
      return await response.promise;
    });
    const errors: Error[] = [];
    client.on('error', (error: Error) => errors.push(error));
    await client.ready();

    const pending = client.getConfig('late-data-id', 'late-group');
    await started.promise;
    client.close();
    await assert.rejects(pending, NacosConnectionError);

    response.resolve({ status: 200, data: 'late-value', headers: {} });
    await flush();

    const snapshot = (client as any)._client.snapshot;
    assert.strictEqual(await snapshot.get(snapshotKey('late-data-id', 'late-group')), null);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(requests, ['GET']);
  });

  it('LC-06: close during snapshot save restores the previous snapshot state', async () => {
    for (const existing of ['existing-value', null] as const) {
      const dataId = `save-race-id-${existing === null ? 'empty' : 'existing'}`;
      const group = 'save-race-group';
      const response = deferred<ConfigHttpResponse>();
      const client = createClient(async () => await response.promise);
      await client.ready();
      const snapshot = (client as any)._client.snapshot;
      const key = snapshotKey(dataId, group);
      if (existing !== null) {
        await snapshot.save(key, existing);
      }

      const originalSave = snapshot.save.bind(snapshot);
      const originalSaveRecord = snapshot.saveSnapshotRecord.bind(snapshot);
      const originalDelete = snapshot.delete.bind(snapshot);
      const restored = deferred<void>();
      mm(snapshot, 'save', async (snapshotFileKey: string, value: string) => {
        await originalSave(snapshotFileKey, value);
        if (snapshotFileKey === key) {
          client.close();
        }
      });
      mm(snapshot, 'saveSnapshotRecord', async (snapshotFileKey: string, record: any) => {
        await originalSaveRecord(snapshotFileKey, record);
        if (snapshotFileKey === key) {
          restored.resolve();
        }
      });
      mm(snapshot, 'delete', async (snapshotFileKey: string) => {
        await originalDelete(snapshotFileKey);
        if (snapshotFileKey === key) {
          restored.resolve();
        }
      });

      const pending = client.getConfig(dataId, group);
      response.resolve({ status: 200, data: 'new-value', headers: {} });
      await assert.rejects(pending, NacosConnectionError);
      await restored.promise;
      assert.strictEqual(await snapshot.get(key), existing);
    }
  });

  it('LC-06: close during snapshot clear restores encoded and legacy snapshots', async () => {
    const dataId = 'clear:race-id';
    const group = 'clear:race-group';
    const encodedKey = path.join(
      'config',
      'CURRENT_UNIT',
      'default_tenant',
      encodeURIComponent(group),
      encodeURIComponent(dataId),
    );
    const legacyKey = path.join('config', 'CURRENT_UNIT', 'default_tenant', group, dataId);
    const client = createClient(async () => ({ status: 404, data: '', headers: {} }));
    await client.ready();
    const snapshot = (client as any)._client.snapshot;
    await snapshot.save(encodedKey, 'encoded-value');
    await snapshot.save(legacyKey, 'legacy-value');

    const originalDelete = snapshot.delete.bind(snapshot);
    const originalSaveRecord = snapshot.saveSnapshotRecord.bind(snapshot);
    const restored = deferred<void>();
    const restoredKeys: string[] = [];
    mm(snapshot, 'delete', async (snapshotFileKey: string) => {
      await originalDelete(snapshotFileKey);
      if (snapshotFileKey === encodedKey) {
        client.close();
      }
    });
    mm(snapshot, 'saveSnapshotRecord', async (snapshotFileKey: string, record: any) => {
      await originalSaveRecord(snapshotFileKey, record);
      restoredKeys.push(snapshotFileKey);
      if (restoredKeys.includes(encodedKey) && restoredKeys.includes(legacyKey)) {
        restored.resolve();
      }
    });

    const pending = client.getConfig(dataId, group);
    await assert.rejects(pending, NacosConnectionError);
    await restored.promise;
    assert.strictEqual(await snapshot.get(encodedKey), 'encoded-value');
    assert.strictEqual(await snapshot.get(legacyKey), 'legacy-value');
  });

  it('LC-06: custom HTTP agents receive the shutdown signal and observe close', async () => {
    const received: Array<Record<string, any>> = [];
    class CustomHttpAgent {
      constructor(options: Record<string, any>) {
        received.push(options);
      }
      async request(): Promise<string | null> {
        return null;
      }
    }
    const client = createClient(async () => ({ status: 200, data: 'v', headers: {} }), {
      httpAgent: CustomHttpAgent,
    });
    await client.ready();
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].shutdownSignal.stopped, false);
    client.close();
    assert.strictEqual(received[0].shutdownSignal.stopped, true);
  });

  it('LC-06: close stops an in-flight failed getConfig without retry or snapshot fallback', async () => {
    const started = deferred<void>();
    const response = deferred<ConfigHttpResponse>();
    const requests: string[] = [];
    const client = createClient(async (_url, options) => {
      requests.push(options?.method || 'GET');
      started.resolve();
      return await response.promise;
    });
    const errors: Error[] = [];
    client.on('error', (error: Error) => errors.push(error));
    await client.ready();
    const snapshot = (client as any)._client.snapshot;
    await snapshot.save(snapshotKey('retry-data-id', 'retry-group'), 'existing-value');

    const pending = client.getConfig('retry-data-id', 'retry-group');
    await started.promise;
    client.close();
    await assert.rejects(pending, NacosConnectionError);

    response.reject(new Error('late network failure'));
    await flush();

    assert.strictEqual(requests.length, 1);
    assert.deepStrictEqual(errors, []);
  });

  it('LC-06: close rejects an in-flight remove and keeps the snapshot', async () => {
    const started = deferred<void>();
    const response = deferred<ConfigHttpResponse>();
    const requests: string[] = [];
    const client = createClient(async (_url, options) => {
      requests.push(options?.method || 'GET');
      started.resolve();
      return await response.promise;
    });
    await client.ready();
    const snapshot = (client as any)._client.snapshot;
    const key = snapshotKey('remove-id', 'remove-group');
    await snapshot.save(key, 'existing-value');

    const pending = client.remove('remove-id', 'remove-group');
    await started.promise;
    client.close();
    await assert.rejects(pending, NacosConnectionError);

    response.resolve({ status: 200, data: '', headers: {} });
    await flush();

    assert.strictEqual(await snapshot.get(key), 'existing-value');
    assert.deepStrictEqual(requests, ['DELETE']);
  });

  it('LC-06: close rejects in-flight publishSingle and publishConfigCas without late completion', async () => {
    const cases: Array<{
      label: string;
      start: (client: NacosConfigClient) => Promise<unknown>;
      lateResponse: ConfigHttpResponse;
    }> = [
      {
        label: 'publishSingle',
        start: (client) => client.publishSingle('publish-id', 'publish-group', 'value'),
        lateResponse: { status: 200, data: 'true', headers: {} },
      },
      {
        label: 'publishConfigCas',
        start: (client) => client.publishConfigCas('cas-id', 'cas-group', 'value', 'expected-md5'),
        lateResponse: { status: 409, data: 'conflict', headers: {} },
      },
    ];

    for (const testCase of cases) {
      const started = deferred<void>();
      const response = deferred<ConfigHttpResponse>();
      const requests: string[] = [];
      const client = createClient(async (_url, options) => {
        requests.push(options?.method || 'GET');
        started.resolve();
        return await response.promise;
      });
      await client.ready();

      const pending = testCase.start(client);
      await started.promise;
      client.close();
      await assert.rejects(
        pending,
        (error: unknown) => error instanceof NacosConnectionError,
        testCase.label,
      );

      response.resolve(testCase.lateResponse);
      await flush();
      assert.deepStrictEqual(requests, ['POST'], testCase.label);
    }
  });

  it('LC-06: close during initial subscribe sync drops late delivery and skips long polling', async () => {
    const started = deferred<void>();
    const response = deferred<ConfigHttpResponse>();
    const requests: string[] = [];
    const client = createClient(async (_url, options) => {
      requests.push(options?.method || 'GET');
      started.resolve();
      return await response.promise;
    });
    const errors: Error[] = [];
    const deliveries: Array<string | null> = [];
    client.on('error', (error: Error) => errors.push(error));
    await client.ready();

    client.subscribe({ dataId: 'subscribe-id', group: 'subscribe-group' }, (content) =>
      deliveries.push(content),
    );
    await started.promise;
    client.close();

    response.resolve({ status: 200, data: 'late-subscribe-value', headers: {} });
    await flush(8);

    const snapshot = (client as any)._client.snapshot;
    assert.strictEqual(await snapshot.get(snapshotKey('subscribe-id', 'subscribe-group')), null);
    assert.deepStrictEqual(deliveries, []);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(requests, ['GET']);
    assert.strictEqual((client as any)._client.clients.size, 0);
  });

  it('LC-06 / LC-07: ClientWorker cancels and unrefs its long-poll backoff timer on close', async () => {
    const timers = new Map<object, { delay: number; run: () => void; unrefCalled: boolean }>();
    mm(global, 'setTimeout', (callback: () => void, delay: number) => {
      const timer = { delay, run: callback, unrefCalled: false };
      const handle = {
        unref() {
          timer.unrefCalled = true;
        },
      };
      timers.set(handle, timer);
      return handle;
    });
    mm(global, 'clearTimeout', (handle: object) => {
      timers.delete(handle);
    });

    const configuration = createDefaultConfiguration({
      serverAddr: 'unit.invalid:8848',
      namespace: '',
      cacheDir,
    });
    const snapshot = new Snapshot({ configuration });
    mm(snapshot, 'get', async () => null);
    mm(snapshot, 'save', async () => {});
    mm(snapshot, 'delete', async () => {});
    mm(snapshot, 'getFailover', async () => null);
    mm(snapshot, 'getFailoverMtime', async () => null);
    const requests: string[] = [];
    const failure = new Error('controlled long-poll failure');
    const httpAgent = {
      request: async (_path: string, options?: { method?: string }) => {
        requests.push(options?.method || 'GET');
        if (options?.method === 'POST') {
          throw failure;
        }
        return 'initial-value';
      },
    };
    configuration.merge({ snapshot, httpAgent });
    const worker = new ClientWorker({ configuration });
    workers.push(worker);

    const errorEvent = once(worker as any, 'error');
    worker.subscribe({ dataId: 'poll-id', group: 'poll-group' }, () => {});
    const [error] = await errorEvent;
    assert.strictEqual(error, failure);
    assert.strictEqual(error.name, 'NacosLongPullingError');
    assert.strictEqual(timers.size, 1);
    const [timer] = [...timers.values()];
    assert.strictEqual(timer.delay, 2000);
    assert.strictEqual(timer.unrefCalled, true);

    worker.close();
    worker.close();
    assert.strictEqual(timers.size, 0);

    const postCloseErrors: Error[] = [];
    (worker as any).on('error', (err: Error) => postCloseErrors.push(err));
    const postCloseDeliveries: Array<string | null> = [];
    const requestsAfterClose = requests.length;
    worker.subscribe({ dataId: 'after-close-id', group: 'after-close-group' }, (content) =>
      postCloseDeliveries.push(content),
    );
    worker.unSubscribe({ dataId: 'after-close-id', group: 'after-close-group' });
    await assert.rejects(
      worker.getConfig('after-close-id', 'after-close-group'),
      NacosConnectionError,
    );
    await assert.rejects(
      worker.publishSingle('after-close-id', 'after-close-group', 'v'),
      NacosConnectionError,
    );
    await assert.rejects(
      worker.publishConfigCas('after-close-id', 'after-close-group', 'v', 'md5'),
      NacosConnectionError,
    );
    await assert.rejects(
      worker.remove('after-close-id', 'after-close-group'),
      NacosConnectionError,
    );
    (worker as any)._error(new Error('late worker error'));
    await flush();

    assert.strictEqual(timers.size, 0);
    assert.strictEqual(requests.length, requestsAfterClose);
    assert.deepStrictEqual(postCloseDeliveries, []);
    assert.deepStrictEqual(postCloseErrors, []);
  });
});
