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
import * as mm from 'mm';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';
import {
  NacosUnsupportedError,
  NacosValidationError,
} from '../../../packages/client/src/common/errors';

const logger = { info() {}, debug() {}, warn() {}, error() {} };

describe('test/unit/naming/public_api_validation.test.ts', () => {
  let client: NacosNamingClient;
  let requests: Array<{ message: any; type: string }>;

  beforeEach(async function () {
    this.timeout(10000);
    requests = [];
    client = new NacosNamingClient({
      logger,
      serverList: '127.0.0.1:8848',
    });
    client.on('error', () => {
      /* background failures are covered by their own tests */
    });
    mm((client as any)._connection, 'connect', async () => {
      /* no server in this suite */
    });
    mm((client as any)._transportClient, 'request', async (message: any, type: string) => {
      requests.push({ message, type });
      return { resultCode: 200 };
    });
    mm((client as any)._transportClient, 'isConnected', () => true);
    await client.ready();
  });

  afterEach(async () => {
    mm.restore();
    await client.close();
  });

  it('[NAM-59][BND-03] rejects invalid arguments before recording intent or sending', async () => {
    const invalid = [
      () => client.registerInstance('', { ip: '10.0.0.1', port: 8848 }),
      () => client.registerInstance('unit.api', { ip: '', port: 8848 } as any),
      () => client.registerInstance('unit.api', { ip: '10.0.0.1', port: 0 } as any),
      () => client.registerInstance('unit.api', { ip: '10.0.0.1', port: 70000 } as any),
      () => client.registerInstance('unit.api', { ip: '10.0.0.1', port: 8848 }, ''),
      () => client.deregisterInstance('', { ip: '10.0.0.1', port: 8848 }),
      () => client.batchRegisterInstance('unit.api', 'not-an-array' as any),
      () => client.batchDeregisterInstance('unit.api', []),
      () => client.batchRegisterInstance('unit.api', [{ ip: '', port: 8848 } as any]),
    ];
    for (const run of invalid) {
      await assert.rejects(() => run(), NacosValidationError);
    }

    assert.strictEqual(requests.length, 0);
    const delegate = (client as any)._delegate;
    assert.deepStrictEqual(delegate.registry.all(), []);
    assert.deepStrictEqual(delegate.subscriptions.all(), []);
  });

  it('[BND-04] rejects a persistent instance in a batch call', async () => {
    const persistent = [{ ip: '10.0.0.9', port: 8848, ephemeral: false }];
    await assert.rejects(
      () => client.batchRegisterInstance('unit.api', persistent),
      NacosValidationError,
    );
    await assert.rejects(
      () => client.batchDeregisterInstance('unit.api', persistent),
      NacosValidationError,
    );
    assert.strictEqual(requests.length, 0);
  });

  it('[HTTP-03] rejects the new batch APIs on the HTTP transport', async () => {
    const httpClient = new NacosNamingClient({
      logger,
      transport: 'http',
      serverList: '127.0.0.1:8848',
    });
    try {
      await assert.rejects(
        () => httpClient.batchRegisterInstance('unit.http', []),
        NacosUnsupportedError,
      );
      await assert.rejects(
        () => httpClient.batchDeregisterInstance('unit.http', []),
        NacosUnsupportedError,
      );
    } finally {
      await httpClient.close();
    }
  });
});
