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
import { HostReactor } from '../../../packages/client/src/naming/host_reactor';
import { NacosAuthError } from '../../../packages/client/src/common/errors';
import { Host } from '../../../packages/client/src/naming/interface';

const serviceName = 'DEFAULT_GROUP@@unit.denied';
const clusters = '';
const key = `${serviceName}@@${clusters}`;
const first: Host = {
  ip: '10.0.0.1',
  port: 8848,
  weight: 1,
  healthy: true,
  enabled: true,
  clusterName: 'DEFAULT',
};

const logger = { info() {}, debug() {}, warn() {}, error() {} };

function view(hosts: Host[]): string {
  return JSON.stringify({ name: serviceName, clusters, hosts, lastRefTime: 1, cacheMillis: 60000 });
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

async function waitUntil(check: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

describe('test/unit/naming/host_reactor_grpc_errors.test.ts', () => {
  let reactor: HostReactor;
  let queryCalls: number;
  let query: () => Promise<string>;
  let errors: Error[];

  beforeEach(async () => {
    queryCalls = 0;
    errors = [];
    query = async () => {
      throw new Error('unexpected query');
    };
    reactor = new HostReactor({
      logger,
      transport: 'grpc',
      serverProxy: {
        ready: async () => {},
        queryList: async () => {
          queryCalls += 1;
          return query();
        },
      },
    });
    reactor.on('error', (error: Error) => errors.push(error));
    await reactor.ready();
  });

  afterEach(async () => {
    await reactor.close();
  });

  it('[NAM-05] rejects a cold discovery failure with nothing cached', async () => {
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    query = async () => {
      throw denied;
    };

    await assert.rejects(
      () => reactor.getServiceInfo(serviceName, clusters),
      (error: unknown) => error === denied && error instanceof NacosAuthError,
    );
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
    assert.strictEqual(queryCalls, 1);
  });

  it('[F2] shares one cold fetch and replays its failure to three concurrent callers', async () => {
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    const response = deferred<string>();
    query = () => response.promise;

    const settled = Promise.allSettled([
      reactor.getServiceInfo(serviceName, clusters),
      reactor.getServiceInfo(serviceName, clusters),
      reactor.getServiceInfo(serviceName, clusters),
    ]);
    await Promise.resolve();
    assert.strictEqual(queryCalls, 1, 'concurrent cold reads must share one query');

    response.reject(denied);
    const results = await settled;
    assert.strictEqual(results.length, 3);
    for (const result of results) {
      assert.strictEqual(result.status, 'rejected');
      assert.strictEqual((result as PromiseRejectedResult).reason, denied);
    }
    assert.deepStrictEqual(reactor.getServiceInfoMap, {});
  });

  it('[NAM-06] keeps the cached value and reports the failure on a background refresh', async () => {
    reactor.processServiceJSON(view([first]));
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    query = async () => {
      throw denied;
    };

    await reactor.updateServiceNow(serviceName, clusters);

    assert.deepStrictEqual(errors, [denied]);
    const info = await reactor.getServiceInfo(serviceName, clusters);
    assert.deepStrictEqual(info!.hosts, [first]);
  });

  it('routes a cold subscription failure to the error event instead of rejecting unhandled', async () => {
    const denied = new NacosAuthError('forbidden', { resultCode: 500, errorCode: 403 });
    query = async () => {
      throw denied;
    };
    const delivered: Host[][] = [];

    reactor.subscribe({ serviceName, clusters }, (hosts) => delivered.push(hosts));
    await waitUntil(() => errors.includes(denied));

    assert.deepStrictEqual(delivered, []);
    assert.strictEqual(reactor.getServiceInfoMap[key], undefined);
  });
});
