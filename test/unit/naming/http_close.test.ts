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

import * as assert from 'node:assert/strict';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

describe('test/unit/naming/http_close.test.ts', () => {
  it('LC-06: close() shuts down the HTTP naming proxy and cancels its endpoint refresh timer', async () => {
    const requests: string[] = [];
    const client = new NacosNamingClient({
      logger,
      transport: 'http',
      endpoint: '127.0.0.1:8849',
      vipSrvRefInterMillis: 60000,
      httpclient: {
        request: async (url: string) => {
          requests.push(url);
          return { status: 200, data: '127.0.0.1:8848' };
        },
      },
    });
    try {
      await client.ready();
      const proxy = (client as any)._serverProxy;
      const timer = proxy._refreshTimer as NodeJS.Timeout;
      assert(timer, 'the endpoint refresh timer is scheduled');
      assert.deepStrictEqual(requests, ['http://127.0.0.1:8849/nacos/serverlist']);

      await client.close();

      assert.strictEqual(proxy._closed, true, 'the HTTP naming proxy is closed');
      assert.strictEqual(proxy._refreshTimer, null, 'close releases the refresh timer');
      assert.strictEqual(proxy._refreshResolve, null, 'close releases the refresh waiter');
      assert.strictEqual((timer as any)._destroyed, true, 'close cancels the timeout');
    } finally {
      await client.close();
    }
  });
});
