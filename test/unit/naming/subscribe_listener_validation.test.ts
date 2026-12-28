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
import { NacosErrorCode, NacosValidationError } from '../../../packages/client/src/common/errors';

const logger = { info() {}, debug() {}, warn() {}, error() {} };

function assertListenerValidationError(run: () => void): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof NacosValidationError);
    assert.strictEqual(error.code, NacosErrorCode.VALIDATION_ERROR);
    assert.match(error.message, /listener/);
    return true;
  });
}

describe('test/unit/naming/subscribe_listener_validation.test.ts', () => {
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

  it('[NAM-75] rejects a missing or non-function listener before any naming state changes', () => {
    const invalidListeners = [undefined, null, 'not-a-listener', 123, {}, []] as any[];
    for (const listener of invalidListeners) {
      assertListenerValidationError(() => client.subscribe('unit.api', listener));
      assertListenerValidationError(() =>
        client.subscribe({ serviceName: 'unit.api', groupName: 'DEFAULT_GROUP' }, listener),
      );
    }

    assert.strictEqual(requests.length, 0);
    const delegate = (client as any)._delegate;
    assert.deepStrictEqual(delegate.subscriptions.all(), []);
    assert.deepStrictEqual((client as any)._hostReactor.getServiceInfoMap, {});
  });

  it('[NAM-75] rejects invalid listeners on the HTTP transport without registering state', async () => {
    const httpClient = new NacosNamingClient({
      logger,
      transport: 'http',
      serverList: '127.0.0.1:8848',
    });
    httpClient.on('error', () => {
      /* no server in this suite */
    });
    try {
      assertListenerValidationError(() =>
        httpClient.subscribe(
          { serviceName: 'unit.http', groupName: 'DEFAULT_GROUP' },
          undefined as any,
        ),
      );
      assertListenerValidationError(() => httpClient.subscribe('unit.http', null as any));
      assert.deepStrictEqual((httpClient as any)._hostReactor.getServiceInfoMap, {});
    } finally {
      await httpClient.close();
    }
  });
});
