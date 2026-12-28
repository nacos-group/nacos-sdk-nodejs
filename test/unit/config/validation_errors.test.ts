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
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { NacosConfigClient } from '../../../packages/client/src';
import { NacosErrorCode, NacosValidationError } from '../../../packages/client/src/common/errors';
import { checkParameters } from '../../../packages/client/src/config/utils';

class ControlledWorker extends EventEmitter {
  calls: unknown[] = [];

  ready(callback: () => void): void {
    queueMicrotask(callback);
  }

  async getConfig(...args: unknown[]): Promise<string> {
    this.calls.push(['getConfig', ...args]);
    return 'value';
  }

  async publishSingle(...args: unknown[]): Promise<boolean> {
    this.calls.push(['publishSingle', ...args]);
    return true;
  }

  async publishConfigCas(...args: unknown[]): Promise<boolean> {
    this.calls.push(['publishConfigCas', ...args]);
    return true;
  }

  async remove(...args: unknown[]): Promise<boolean> {
    this.calls.push(['remove', ...args]);
    return true;
  }

  subscribe(...args: unknown[]): void {
    this.calls.push(['subscribe', ...args]);
  }

  unSubscribe(...args: unknown[]): void {
    this.calls.push(['unSubscribe', ...args]);
  }

  async close(): Promise<void> {
    this.calls.push(['close']);
  }
}

function isValidationError(error: unknown, pattern: RegExp): boolean {
  assert.ok(error instanceof NacosValidationError);
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'NacosValidationError');
  assert.equal(error.code, NacosErrorCode.VALIDATION_ERROR);
  assert.match(error.message, pattern);
  return true;
}

describe('config parameter validation errors', () => {
  it('BND-01: checkParameters throws NacosValidationError for invalid arguments', () => {
    assert.throws(
      () => checkParameters('bad data id', 'DEFAULT_GROUP'),
      (error) => isValidationError(error, /\[dataId\]/),
    );
    assert.throws(
      () => checkParameters('data-id', 'bad group'),
      (error) => isValidationError(error, /\[group\]/),
    );
    assert.throws(
      () => checkParameters('data-id', 'DEFAULT_GROUP', 'bad datum id'),
      (error) => isValidationError(error, /\[datumId\]/),
    );
    assert.throws(
      () => checkParameters(['data-id', 'bad data id'], 'DEFAULT_GROUP'),
      (error) => isValidationError(error, /\[dataId\]/),
    );
    assert.throws(
      () => checkParameters([], 'DEFAULT_GROUP'),
      (error) => isValidationError(error, /dataIds must not be empty/),
    );
    assert.throws(
      () => checkParameters('data-id', ''),
      (error) => isValidationError(error, /\[group\]/),
    );
    assert.doesNotThrow(() => checkParameters('data-id', 'DEFAULT_GROUP'));
    assert.doesNotThrow(() => checkParameters(['data-id', 'another-id'], 'DEFAULT_GROUP'));
  });

  it('BND-01: public Config methods reject before delegating to the worker', async () => {
    const worker = new ControlledWorker();
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      cluster: () => ({ create: () => worker }),
    });
    try {
      await client.ready();
      await assert.rejects(client.getConfig('', 'DEFAULT_GROUP'), (error) =>
        isValidationError(error, /\[dataId\]/),
      );
      await assert.rejects(client.getConfig('data-id', 'bad group'), (error) =>
        isValidationError(error, /\[group\]/),
      );
      await assert.rejects(client.publishSingle('data-id', '', 'content'), (error) =>
        isValidationError(error, /\[group\]/),
      );
      await assert.rejects(client.remove('bad data id', 'DEFAULT_GROUP'), (error) =>
        isValidationError(error, /\[dataId\]/),
      );
      await assert.rejects(client.batchGetConfig([], 'DEFAULT_GROUP'), (error) =>
        isValidationError(error, /dataIds must not be empty/),
      );
      await assert.rejects(
        client.publishAggr('data-id', 'DEFAULT_GROUP', 'bad datum id', 'content'),
        (error) => isValidationError(error, /\[datumId\]/),
      );
      assert.throws(
        () => client.subscribe({ dataId: '', group: 'DEFAULT_GROUP' }, () => {}),
        (error) => isValidationError(error, /\[dataId\]/),
      );
      assert.deepEqual(worker.calls, []);
    } finally {
      await client.close();
    }
  });

  it('BND-01: publishConfigCas rejects a missing casMd5 with NacosValidationError before sending', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-config-validation-'));
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'http',
      cacheDir,
    });
    let requested = false;
    (client as any)._client.getClient = () => {
      requested = true;
      return {};
    };
    try {
      await assert.rejects(
        client.publishConfigCas('data-id', 'DEFAULT_GROUP', 'content', ''),
        (error) => isValidationError(error, /requires casMd5/),
      );
      assert.equal(requested, false);
    } finally {
      await client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });
});
