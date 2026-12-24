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
import {
  ConfigFilter,
  ConfigFilterChain,
  ConfigFilterContext,
  FilterPublishInput,
  FilterResponseInput,
  isNonRetryableFilterError,
} from '../../../packages/client/src/config/config_filter';
import { NacosErrorCode, NacosValidationError } from '../../../packages/client/src/common/errors';

function responseInput(overrides: Partial<FilterResponseInput> = {}): FilterResponseInput {
  return {
    dataId: 'data-id',
    group: 'group',
    namespace: 'namespace',
    source: 'snapshot',
    content: 'raw',
    ...overrides,
  };
}

function publishInput(overrides: Partial<FilterPublishInput> = {}): FilterPublishInput {
  return {
    dataId: 'data-id',
    group: 'group',
    namespace: 'namespace',
    content: 'plain',
    ...overrides,
  };
}

describe('ConfigFilterChain', () => {
  describe('ordering', () => {
    it('CFG-40: runs filters in ascending order and keeps insertion order for ties', async () => {
      const chain = new ConfigFilterChain();
      const calls: string[] = [];
      const filter = (name: string, order: number): ConfigFilter => ({
        name,
        order,
        onResponse: () => {
          calls.push(name);
        },
      });
      chain.add(filter('b', 2));
      chain.add(filter('a', 1));
      chain.add(filter('c', 1));

      const result = await chain.runOnResponse(responseInput(), new AbortController().signal);

      assert.deepStrictEqual(calls, ['a', 'c', 'b']);
      assert.deepStrictEqual(result, { content: 'raw' });
    });
  });

  describe('duplicates', () => {
    it('CFG-41: ignores a filter whose name already exists', async () => {
      const chain = new ConfigFilterChain();
      const calls: string[] = [];
      chain.add({
        name: 'cipher',
        order: 1,
        onResponse: (ctx) => {
          calls.push('original');
          ctx.content = 'original-content';
        },
      });
      chain.add({
        name: 'cipher',
        order: 0,
        onResponse: (ctx) => {
          calls.push('duplicate');
          ctx.content = 'duplicate-content';
        },
      });

      const result = await chain.runOnResponse(responseInput(), new AbortController().signal);

      assert.deepStrictEqual(calls, ['original']);
      assert.deepStrictEqual(result, { content: 'original-content' });
    });
  });

  describe('onResponse', () => {
    it('CFG-43: receives a context copy and returns the mutated content', async () => {
      const chain = new ConfigFilterChain();
      const signal = new AbortController().signal;
      const input = responseInput({ content: 'raw', encryptedDataKey: 'edk-v1' });
      let seen: ConfigFilterContext | undefined;
      let seenBySecondFilter: string | undefined;
      chain.add({
        name: 'first',
        order: 1,
        onResponse: (ctx) => {
          seen = ctx;
          ctx.content = `${ctx.content}-first`;
        },
      });
      chain.add({
        name: 'second',
        order: 2,
        onResponse: (ctx) => {
          seenBySecondFilter = ctx.content;
          ctx.content = `${ctx.content}-second`;
        },
      });

      const result = await chain.runOnResponse(input, signal);

      assert.deepStrictEqual(result, { content: 'raw-first-second' });
      assert.strictEqual(input.content, 'raw');
      assert.ok(seen);
      assert.strictEqual(seen.dataId, 'data-id');
      assert.strictEqual(seen.group, 'group');
      assert.strictEqual(seen.namespace, 'namespace');
      assert.strictEqual(seen.source, 'snapshot');
      assert.strictEqual(seen.encryptedDataKey, 'edk-v1');
      assert.strictEqual(seen.signal, signal);
      assert.strictEqual(seenBySecondFilter, 'raw-first');
    });
  });

  describe('onPublish', () => {
    it('omits source on publish and returns mutated content and encryptedDataKey', async () => {
      const chain = new ConfigFilterChain();
      const signal = new AbortController().signal;
      const input = publishInput();
      chain.add({
        name: 'encrypt',
        order: 1,
        onPublish: (ctx) => {
          assert.strictEqual('source' in ctx, false);
          assert.strictEqual(ctx.source, undefined);
          assert.strictEqual(ctx.signal, signal);
          ctx.content = 'cipher';
          ctx.encryptedDataKey = 'edk-v1';
        },
      });
      chain.add({
        name: 'audit',
        order: 2,
        onPublish: (ctx) => {
          assert.strictEqual('source' in ctx, false);
          assert.strictEqual(ctx.encryptedDataKey, 'edk-v1');
          ctx.content = `${ctx.content}-audited`;
        },
      });

      const result = await chain.runOnPublish(input, signal);

      assert.deepStrictEqual(result, { content: 'cipher-audited', encryptedDataKey: 'edk-v1' });
      assert.strictEqual(input.content, 'plain');
      assert.strictEqual('encryptedDataKey' in input, false);
    });

    it('returns only content when no filter sets encryptedDataKey', async () => {
      const chain = new ConfigFilterChain();
      chain.add({
        name: 'prefix',
        order: 1,
        onPublish: (ctx) => {
          ctx.content = `prefix-${ctx.content}`;
        },
      });

      const result = await chain.runOnPublish(publishInput(), new AbortController().signal);

      assert.deepStrictEqual(result, { content: 'prefix-plain' });
      assert.strictEqual('encryptedDataKey' in result, false);
    });
  });

  describe('failure', () => {
    it('rejects the chain with the thrown error', async () => {
      const chain = new ConfigFilterChain();
      const failure = new Error('filter failed');
      let laterFilterCalled = false;
      chain.add({
        name: 'failing',
        order: 1,
        onResponse: () => {
          throw failure;
        },
      });
      chain.add({
        name: 'later',
        order: 2,
        onResponse: () => {
          laterFilterCalled = true;
        },
      });

      await assert.rejects(
        chain.runOnResponse(responseInput(), new AbortController().signal),
        (error: unknown) => error === failure,
      );
      assert.strictEqual(laterFilterCalled, false);
    });

    it('identifies errors marked non-retryable', () => {
      assert.strictEqual(isNonRetryableFilterError({ retryable: false }), true);
      assert.strictEqual(isNonRetryableFilterError({ retryable: true }), false);
      assert.strictEqual(isNonRetryableFilterError(new Error('boom')), false);
      assert.strictEqual(isNonRetryableFilterError(null), false);
      assert.strictEqual(isNonRetryableFilterError(undefined), false);
    });
  });

  describe('close', () => {
    it('CFG-46: closes each filter once and reports rejected close promises', async () => {
      const chain = new ConfigFilterChain();
      const calls: string[] = [];
      const failure = new Error('close failed');
      chain.add({
        name: 'first',
        order: 1,
        close: () => {
          calls.push('first');
        },
      });
      chain.add({
        name: 'second',
        order: 2,
        close: () => {
          calls.push('second');
          return Promise.reject(failure);
        },
      });
      chain.add({
        name: 'third',
        order: 3,
        close: () => {
          calls.push('third');
        },
      });

      const errors: unknown[] = [];
      chain.close((error) => errors.push(error));
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepStrictEqual(calls, ['first', 'second', 'third']);
      assert.deepStrictEqual(errors, [failure]);
    });

    it('CFG-46: close is idempotent and clears filters so closed filters cannot run', async () => {
      const chain = new ConfigFilterChain();
      let closeCalls = 0;
      let responseCalls = 0;
      let publishCalls = 0;
      chain.add({
        name: 'closed-filter',
        order: 1,
        onResponse: () => {
          responseCalls += 1;
        },
        onPublish: () => {
          publishCalls += 1;
        },
        close: () => {
          closeCalls += 1;
        },
      });

      const errors: unknown[] = [];
      chain.close((error) => errors.push(error));
      chain.close((error) => errors.push(error));
      chain.add({
        name: 'closed-filter',
        order: 1,
        onResponse: () => {
          responseCalls += 1;
        },
      });
      chain.add({
        name: 'late-filter',
        order: 1,
        onResponse: () => {
          responseCalls += 1;
        },
      });

      const response = await chain.runOnResponse(responseInput(), new AbortController().signal);
      const publish = await chain.runOnPublish(publishInput(), new AbortController().signal);

      assert.strictEqual(closeCalls, 1);
      assert.strictEqual(responseCalls, 0);
      assert.strictEqual(publishCalls, 0);
      assert.deepStrictEqual(errors, []);
      assert.deepStrictEqual(response, { content: 'raw' });
      assert.deepStrictEqual(publish, { content: 'plain' });
    });
  });

  describe('validation', () => {
    it('rejects invalid filters with NacosValidationError', () => {
      const chain = new ConfigFilterChain();
      assert.throws(() => chain.add({ name: '', order: 1 }), NacosValidationError);
      assert.throws(() => chain.add({ name: 'x', order: Number.NaN }), NacosValidationError);
      assert.throws(
        () => chain.add({ name: 'x', order: Number.POSITIVE_INFINITY }),
        NacosValidationError,
      );
      assert.throws(
        () =>
          chain.add({
            name: 'x',
            order: 1,
            onPublish: 'not-a-function' as unknown as () => void,
          }),
        NacosValidationError,
      );
      assert.throws(
        () =>
          chain.add({
            name: 'x',
            order: 1,
            onResponse: 'not-a-function' as unknown as () => void,
          }),
        NacosValidationError,
      );
      assert.throws(
        () =>
          chain.add({
            name: 'x',
            order: 1,
            close: 'not-a-function' as unknown as () => void,
          }),
        NacosValidationError,
      );
      assert.throws(
        () => chain.add({ name: '', order: 1 }),
        (error: unknown) =>
          error instanceof NacosValidationError && error.code === NacosErrorCode.VALIDATION_ERROR,
      );
    });

    it('CFG-41: ignores a duplicate name before validating its other fields', () => {
      const chain = new ConfigFilterChain();
      chain.add({ name: 'existing', order: 1 });

      assert.doesNotThrow(() =>
        chain.add({
          name: 'existing',
          order: Number.NaN,
          onResponse: 'not-a-function' as unknown as () => void,
        }),
      );
    });
  });

  describe('signal', () => {
    it('passes the same AbortSignal and reflects abort to filters', async () => {
      const controller = new AbortController();
      const chain = new ConfigFilterChain();
      chain.add({
        name: 'abort-aware',
        order: 1,
        onResponse: (ctx) => {
          assert.strictEqual(ctx.signal, controller.signal);
          assert.strictEqual(ctx.signal.aborted, false);
          controller.abort();
          assert.strictEqual(ctx.signal.aborted, true);
        },
        onPublish: (ctx) => {
          assert.strictEqual(ctx.signal, controller.signal);
          assert.strictEqual(ctx.signal.aborted, true);
        },
      });

      await chain.runOnResponse(responseInput(), controller.signal);
      await chain.runOnPublish(publishInput(), controller.signal);
    });
  });
});

describe('NacosErrorCode', () => {
  it('defines the listener blocked error code', () => {
    assert.strictEqual(NacosErrorCode.LISTENER_BLOCKED, 'NACOS_LISTENER_BLOCKED');
  });
});
