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
import { ConfigFilterContext } from '../../../packages/client/src/config/config_filter';
import { ConfigPipeline } from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosServerError,
} from '../../../packages/client/src/common/errors';
import {
  ControlledConfigTransport,
  ControlledRequest,
} from '../../support/config_controlled_transport';
import { flush } from '../../support/fake_clock';
import { MemorySnapshot } from '../../support/memory_snapshot';

const noop = { info() {}, warn() {}, error() {} };

function makePipeline() {
  const transport = new ControlledConfigTransport();
  const snapshot = new MemorySnapshot();
  const namespace = 'public';
  const proxy = new GrpcConfigProxy({ transportClient: transport, namespace, logger: noop });
  const errors: unknown[] = [];
  const pipeline = new ConfigPipeline({
    transport,
    proxy,
    snapshot,
    namespace,
    snapshotKey: (dataId, group) => `${group}/${dataId}`,
    onError: (error) => errors.push(error),
    onLocalRead: () => {},
    logger: noop,
  });
  return { transport, snapshot, proxy, errors, pipeline };
}

function entryCount(pipeline: ConfigPipeline): number {
  return (pipeline as unknown as { _entries: Map<string, unknown> })._entries.size;
}

async function completePublish(
  transport: ControlledConfigTransport,
  publish: () => Promise<boolean>,
  response: unknown = { resultCode: 200 },
): Promise<{ request: ControlledRequest; result: boolean }> {
  const pending = publish();
  await flush();
  const index = transport.lastPendingIndex();
  assert(index >= 0, 'expected a pending ConfigPublishRequest');
  const request = transport.requests[index];
  assert.strictEqual(request.type, 'ConfigPublishRequest');
  transport.respond(index, response);
  const result = await pending;
  return { request, result };
}

describe('ConfigPipeline publish path', () => {
  it('CFG-68: applies onPublish transforms to publishSingle and publishConfigCas', async () => {
    const { transport, pipeline } = makePipeline();
    const contexts: ConfigFilterContext[] = [];
    pipeline.addConfigFilter({
      name: 'publish-transform',
      order: 1,
      onPublish: (ctx) => {
        contexts.push(ctx);
        ctx.content = `${ctx.content}|p`;
        ctx.encryptedDataKey = 'edk-from-filter';
      },
    });

    const single = pipeline.publishSingle('d', 'g', 'raw', 'yaml');
    await flush();
    const singleRequest = transport.lastRequest('ConfigPublishRequest');
    assert(singleRequest, 'expected a ConfigPublishRequest');
    assert.strictEqual(transport.requests.length, 1);
    assert.strictEqual(singleRequest.message.dataId, 'd');
    assert.strictEqual(singleRequest.message.group, 'g');
    assert.strictEqual(singleRequest.message.tenant, 'public');
    assert.strictEqual(singleRequest.message.content, 'raw|p');
    assert.deepStrictEqual(singleRequest.message.additionMap, {
      type: 'yaml',
      encryptedDataKey: 'edk-from-filter',
    });
    assert.strictEqual('casMd5' in singleRequest.message, false);
    transport.respond(0, { resultCode: 200 });
    assert.strictEqual(await single, true);

    const cas = pipeline.publishConfigCas('d', 'g', 'raw', 'cas-md5', 'yaml');
    await flush();
    assert.strictEqual(transport.requests.length, 2);
    const casRequest = transport.lastRequest('ConfigPublishRequest');
    assert(casRequest && casRequest !== singleRequest, 'expected a second ConfigPublishRequest');
    assert.strictEqual(casRequest.message.content, 'raw|p');
    assert.deepStrictEqual(casRequest.message.additionMap, {
      type: 'yaml',
      encryptedDataKey: 'edk-from-filter',
    });
    assert.strictEqual(casRequest.message.casMd5, 'cas-md5');
    transport.respond(1, {
      resultCode: 500,
      errorCode: 20005,
      message: 'caused: Cas publish fail, server md5 may have changed.;',
    });
    assert.strictEqual(await cas, false);

    assert.strictEqual(contexts.length, 2);
    for (const ctx of contexts) {
      assert.strictEqual(ctx.source, undefined);
      assert.strictEqual('source' in ctx, false);
      assert.strictEqual(ctx.namespace, 'public');
    }
  });

  it('CFG-42: rejects both publish calls without sending when onPublish fails', async () => {
    const failure = new Error('publish filter failed');

    const singleFixture = makePipeline();
    singleFixture.pipeline.addConfigFilter({
      name: 'boom',
      order: 1,
      onPublish: () => {
        throw failure;
      },
    });
    await assert.rejects(
      singleFixture.pipeline.publishSingle('d', 'g', 'raw', 'yaml'),
      (error: unknown) => error === failure,
    );
    assert.strictEqual(singleFixture.transport.requests.length, 0);
    assert.strictEqual(singleFixture.transport.autoRequests.length, 0);

    const casFixture = makePipeline();
    casFixture.pipeline.addConfigFilter({
      name: 'boom',
      order: 1,
      onPublish: () => {
        throw failure;
      },
    });
    await assert.rejects(
      casFixture.pipeline.publishConfigCas('d', 'g', 'raw', 'cas-md5', 'yaml'),
      (error: unknown) => error === failure,
    );
    assert.strictEqual(casFixture.transport.requests.length, 0);
    assert.strictEqual(casFixture.transport.autoRequests.length, 0);
  });

  it('sends content and type unchanged with an empty encryptedDataKey without filters', async () => {
    const { transport, pipeline } = makePipeline();

    const { request, result } = await completePublish(transport, () =>
      pipeline.publishSingle('d', 'g', 'unchanged', 'json'),
    );

    assert.strictEqual(result, true);
    assert.strictEqual(request.message.content, 'unchanged');
    assert.deepStrictEqual(request.message.additionMap, {
      type: 'json',
      encryptedDataKey: '',
    });
    assert.strictEqual('casMd5' in request.message, false);
  });

  it('rejects server failures with typed errors and auth failures with NacosAuthError', async () => {
    const serverFixture = makePipeline();
    serverFixture.transport.autoRespond = () => ({
      resultCode: 500,
      errorCode: 500,
      message: 'server rejected',
    });
    await assert.rejects(
      serverFixture.pipeline.publishSingle('d', 'g', 'raw'),
      (error: unknown) =>
        error instanceof NacosServerError &&
        !(error instanceof NacosAuthError) &&
        error.resultCode === 500 &&
        error.errorCode === 500,
    );
    assert.strictEqual(serverFixture.transport.autoRequests.length, 1);

    const authFixture = makePipeline();
    authFixture.transport.autoRespond = () => ({
      resultCode: 401,
      errorCode: 401,
      message: 'no',
    });
    await assert.rejects(authFixture.pipeline.publishSingle('d', 'g', 'raw'), NacosAuthError);
    await assert.rejects(
      authFixture.pipeline.publishConfigCas('d', 'g', 'raw', 'cas-md5'),
      NacosAuthError,
    );
  });

  it('onPublish context mutations cannot mutate pipeline state or later publishes', async () => {
    const { transport, pipeline } = makePipeline();
    const seen: Array<{ content: string; namespace: string }> = [];
    pipeline.addConfigFilter({
      name: 'mutator',
      order: 1,
      onPublish: (ctx) => {
        seen.push({ content: ctx.content, namespace: ctx.namespace });
        const mutable = ctx as unknown as { namespace: string; dataId: string; group: string };
        mutable.namespace = 'tampered';
        mutable.dataId = 'tampered';
        mutable.group = 'tampered';
        ctx.content = `${ctx.content}|p`;
      },
    });

    const first = await completePublish(transport, () =>
      pipeline.publishSingle('d', 'g', 'first', 'yaml'),
    );
    assert.strictEqual(first.result, true);
    assert.strictEqual(first.request.message.dataId, 'd');
    assert.strictEqual(first.request.message.group, 'g');
    assert.strictEqual(first.request.message.tenant, 'public');
    assert.strictEqual(first.request.message.content, 'first|p');
    assert.strictEqual(entryCount(pipeline), 0);

    const second = await completePublish(transport, () =>
      pipeline.publishSingle('d', 'g', 'second', 'yaml'),
    );
    assert.strictEqual(second.result, true);
    assert.strictEqual(second.request.message.dataId, 'd');
    assert.strictEqual(second.request.message.group, 'g');
    assert.strictEqual(second.request.message.tenant, 'public');
    assert.strictEqual(second.request.message.content, 'second|p');
    assert.strictEqual(entryCount(pipeline), 0);
    assert.deepStrictEqual(seen, [
      { content: 'first', namespace: 'public' },
      { content: 'second', namespace: 'public' },
    ]);
  });

  it('LC-06: rejects publishSingle and publishConfigCas after close without filters or proxy requests', async () => {
    const { transport, pipeline } = makePipeline();
    const filterCalls: string[] = [];
    pipeline.addConfigFilter({
      name: 'tracking',
      order: 1,
      onPublish: () => {
        filterCalls.push('publish');
      },
      onResponse: () => {
        filterCalls.push('response');
      },
    });
    pipeline.close();

    await assert.rejects(pipeline.publishSingle('d', 'g', 'raw', 'yaml'), NacosConnectionError);
    await assert.rejects(
      pipeline.publishConfigCas('d', 'g', 'raw', 'cas-md5', 'yaml'),
      NacosConnectionError,
    );

    assert.deepStrictEqual(filterCalls, []);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
  });

  it('LC-06: rejects in-flight publishSingle and publishConfigCas when close is called', async () => {
    const cases: Array<{
      label: string;
      publish: (pipeline: ConfigPipeline) => Promise<boolean>;
    }> = [
      {
        label: 'publishSingle',
        publish: (pipeline) => pipeline.publishSingle('d', 'g', 'raw', 'yaml'),
      },
      {
        label: 'publishConfigCas',
        publish: (pipeline) => pipeline.publishConfigCas('d', 'g', 'raw', 'cas-md5', 'yaml'),
      },
    ];

    for (const testCase of cases) {
      const { transport, pipeline, errors } = makePipeline();
      const pending = testCase.publish(pipeline);
      await flush();
      const index = transport.lastPendingIndex();
      assert(index >= 0, `${testCase.label}: expected a pending ConfigPublishRequest`);
      assert.strictEqual(transport.requests[index].type, 'ConfigPublishRequest');

      pipeline.close();
      transport.respond(index, { resultCode: 200 });

      await assert.rejects(pending, NacosConnectionError, testCase.label);
      assert.deepStrictEqual(errors, [], `${testCase.label}: close must not report an error`);
    }
  });

  it('LC-06: close aborts a pending publish filter and rejects without calling the proxy', async () => {
    const { transport, pipeline, errors } = makePipeline();
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = false;
    pipeline.addConfigFilter({
      name: 'blocking',
      order: 1,
      onPublish: (ctx) => {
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
    });

    const pending = pipeline.publishSingle('d', 'g', 'raw');
    await startedPromise;
    pipeline.close();

    await assert.rejects(pending, NacosConnectionError);
    assert.strictEqual(aborted, true);
    assert.strictEqual(transport.requests.length, 0);
    assert.strictEqual(transport.autoRequests.length, 0);
    assert.deepStrictEqual(errors, []);
  });
});
