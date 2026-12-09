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

import * as assert from 'assert';
import * as mm from 'mm';
import { NacosConfigClient, NacosNamingClient } from '../../../packages/client/src';
import { NacosLoginResponseError } from '../../../packages/client/src/common/errors';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';

const logger = {
  info() {},
  debug() {},
  warn() {},
  error() {},
};

const loginResponseFailures = [
  {
    name: 'a missing tokenTtl',
    message: 'login response is missing tokenTtl',
  },
  {
    name: 'an invalid tokenTtl',
    message: 'login response has an invalid tokenTtl',
  },
];

describe('test/unit/auth/startup_ready.test.ts', () => {
  afterEach(() => {
    mm.restore();
  });

  for (const failure of loginResponseFailures) {
    it(`[F1] rejects Config ready for ${failure.name}`, async () => {
      mm(RpcClient.prototype, 'connect', async () => {
        throw new NacosLoginResponseError(failure.message);
      });
      const client = new NacosConfigClient({ serverAddr: '127.0.0.1:8848' });
      client.on('error', () => {
        /* the startup rejection is asserted through ready() */
      });
      try {
        await assert.rejects(
          client.ready(),
          (error: unknown) =>
            error instanceof NacosLoginResponseError && error.message === failure.message,
        );
        assert.strictEqual(client.isReady, false);
      } finally {
        await client.close();
      }
    });

    it(`[F1] rejects Naming ready for ${failure.name}`, async () => {
      mm(RpcClient.prototype, 'connect', async () => {
        throw new NacosLoginResponseError(failure.message);
      });
      const client = new NacosNamingClient({
        logger,
        serverList: '127.0.0.1:8848',
      });
      client.on('error', () => {
        /* the startup rejection is asserted through ready() */
      });
      try {
        await assert.rejects(
          client.ready(),
          (error: unknown) =>
            error instanceof NacosLoginResponseError && error.message === failure.message,
        );
        assert.strictEqual(client.isReady, false);
      } finally {
        await client.close();
      }
    });
  }
});
