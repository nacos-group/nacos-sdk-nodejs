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
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { getMD5String } from '../../../packages/client/src/config/utils';
import { NacosAuthError, NacosServerError } from '../../../packages/client/src/common/errors';

type PushHandler = (request: any, epoch?: number) => any;

const noopLogger = { info() {}, error() {}, warn() {}, debug() {} };

function createProxy(responder: (request: any, type: string) => any) {
  const captured: Array<{ request: any; type: string }> = [];
  const handlers = new Map<string, PushHandler>();
  const transport: any = {
    epoch: 2,
    request: async (request: any, type: string) => {
      captured.push({ request, type });
      return responder(request, type);
    },
    registerServerPushHandler: (type: string, handler: PushHandler) => {
      handlers.set(type, handler);
    },
    removeServerPushHandler: (type: string) => {
      handlers.delete(type);
    },
    onReconnect: () => {},
  };
  const proxy = new GrpcConfigProxy({
    transportClient: transport,
    namespace: 'public',
    logger: noopLogger,
  });
  return { proxy, captured, handlers, transport };
}

describe('GrpcConfigProxy wire records', () => {
  describe('query', () => {
    it('maps a 200 response to a server record with encryptedDataKey, type and md5', async () => {
      const { proxy, captured } = createProxy(() => ({
        resultCode: 200,
        content: 'abc',
        encryptedDataKey: 'edk',
        contentType: 'yaml',
      }));

      const record = await proxy.query('d', 'g', 'tenant-x');

      assert(record);
      assert.deepStrictEqual(record, {
        content: 'abc',
        encryptedDataKey: 'edk',
        type: 'yaml',
        md5: getMD5String('abc'),
      });
      assert.strictEqual(captured.length, 1);
      assert.strictEqual(captured[0].type, 'ConfigQueryRequest');
      assert.deepStrictEqual(captured[0].request, {
        dataId: 'd',
        group: 'g',
        tenant: 'tenant-x',
      });
    });

    it('keeps an empty content string and resolves the default tenant', async () => {
      const { proxy, captured } = createProxy(() => ({ resultCode: 200, content: '' }));

      const record = await proxy.query('d', 'g');

      assert(record);
      assert.strictEqual(record.content, '');
      assert.strictEqual(record.md5, getMD5String(''));
      assert.deepStrictEqual(captured[0].request, {
        dataId: 'd',
        group: 'g',
        tenant: 'public',
      });
    });

    it('maps empty encryptedDataKey and contentType to undefined fields', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 200,
        content: 'abc',
        encryptedDataKey: '',
        contentType: '',
      }));

      const record = await proxy.query('d', 'g');

      assert(record);
      assert.strictEqual(record.encryptedDataKey, undefined);
      assert.strictEqual(record.type, undefined);
    });

    it('returns null when the server reports errorCode 300 (config not found)', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 500,
        errorCode: 300,
        message: 'config data not exist',
      }));

      assert.strictEqual(await proxy.query('d', 'g'), null);
    });

    it('rejects 401 and 403 result codes with NacosAuthError', async () => {
      for (const code of [401, 403]) {
        const { proxy } = createProxy(() => ({
          resultCode: code,
          errorCode: code,
          message: 'rejected credentials',
        }));
        await assert.rejects(() => proxy.query('d', 'g'), NacosAuthError);
      }
    });

    it('rejects server failures with NacosServerError preserving server fields', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 500,
        errorCode: 500,
        message: 'server failed',
      }));

      await assert.rejects(
        () => proxy.query('d', 'g'),
        (error: unknown) =>
          error instanceof NacosServerError &&
          !(error instanceof NacosAuthError) &&
          error.resultCode === 500 &&
          error.errorCode === 500 &&
          error.message.includes('server failed'),
      );
    });
  });

  describe('publishSingle', () => {
    it('sends type and encryptedDataKey inside additionMap, not at the top level', async () => {
      const { proxy, captured } = createProxy(() => ({ resultCode: 200 }));

      const success = await proxy.publishSingle('d', 'g', 'public', {
        content: 'abc',
        type: 'yaml',
        encryptedDataKey: 'edk',
      });

      assert.strictEqual(success, true);
      assert.strictEqual(captured.length, 1);
      assert.strictEqual(captured[0].type, 'ConfigPublishRequest');
      const request = captured[0].request;
      assert.deepStrictEqual(request, {
        dataId: 'd',
        group: 'g',
        tenant: 'public',
        content: 'abc',
        additionMap: { type: 'yaml', encryptedDataKey: 'edk' },
      });
      assert(!('type' in request));
      assert(!('encryptedDataKey' in request));
    });

    it('sends an empty encryptedDataKey and omits type in additionMap when absent', async () => {
      const { proxy, captured } = createProxy(() => ({ resultCode: 200 }));

      const success = await proxy.publishSingle('d', 'g', undefined, { content: 'abc' });

      assert.strictEqual(success, true);
      const request = captured[0].request;
      assert.strictEqual(request.tenant, 'public');
      assert.deepStrictEqual(request.additionMap, { encryptedDataKey: '' });
      assert(!('type' in request.additionMap));
      assert(!('type' in request));
      assert(!('casMd5' in request));
    });

    it('sends casMd5 only when provided', async () => {
      const withCas = createProxy(() => ({ resultCode: 200 }));
      assert.strictEqual(
        await withCas.proxy.publishSingle('d', 'g', 'public', { content: 'v2' }, 'md5-of-v1'),
        true,
      );
      assert.strictEqual(withCas.captured[0].request.casMd5, 'md5-of-v1');

      const withoutCas = createProxy(() => ({ resultCode: 200 }));
      await withoutCas.proxy.publishSingle('d', 'g', 'public', { content: 'v1' });
      assert(!('casMd5' in withoutCas.captured[0].request));
    });

    it('resolves false on CAS conflict errorCode 20005', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 500,
        errorCode: 20005,
        message: 'resource conflict',
      }));

      const success = await proxy.publishSingle('d', 'g', 'public', { content: 'v2' }, 'stale-md5');

      assert.strictEqual(success, false);
    });

    it('resolves false on a cas publish fail message', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 500,
        errorCode: 500,
        message: 'caused: Cas publish fail, server md5 may have changed.;',
      }));

      const success = await proxy.publishSingle('d', 'g', 'public', { content: 'v2' }, 'stale-md5');

      assert.strictEqual(success, false);
    });

    it('rejects other failures with a typed error preserving server fields', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 500,
        errorCode: 500,
        message: 'server rejected',
      }));

      await assert.rejects(
        () => proxy.publishSingle('d', 'g', 'public', { content: 'abc' }, 'md5-of-v1'),
        (error: unknown) =>
          error instanceof NacosServerError &&
          !(error instanceof NacosAuthError) &&
          error.resultCode === 500 &&
          error.errorCode === 500 &&
          error.message.includes('server rejected'),
      );
    });
  });

  describe('batchListen', () => {
    it('sends listen flag and configListenContexts in a ConfigBatchListenRequest', async () => {
      const { proxy, captured } = createProxy(() => ({ resultCode: 200, changedConfigs: [] }));

      const changed = await proxy.batchListen(
        [{ dataId: 'd', group: 'g', tenant: 'public', md5: 'm1' }],
        true,
      );

      assert.deepStrictEqual(changed, []);
      assert.strictEqual(captured.length, 1);
      assert.strictEqual(captured[0].type, 'ConfigBatchListenRequest');
      assert.deepStrictEqual(captured[0].request, {
        listen: true,
        configListenContexts: [{ dataId: 'd', group: 'g', tenant: 'public', md5: 'm1' }],
      });
    });

    it('returns normalized changedConfigs on a 200 response', async () => {
      const { proxy } = createProxy(() => ({
        resultCode: 200,
        changedConfigs: [
          { dataId: 'd', group: 'g', tenant: '' },
          { dataId: 'd2', group: 'g2' },
        ],
      }));

      const changed = await proxy.batchListen(
        [{ dataId: 'd', group: 'g', tenant: 'public', md5: 'm1' }],
        true,
      );

      assert.deepStrictEqual(changed, [
        { dataId: 'd', group: 'g', tenant: '' },
        { dataId: 'd2', group: 'g2', tenant: '' },
      ]);
    });

    it('sets listen false for un-listen requests', async () => {
      const { proxy, captured } = createProxy(() => ({ resultCode: 200, changedConfigs: [] }));

      await proxy.batchListen([{ dataId: 'd', group: 'g', tenant: 'public', md5: '' }], false);

      assert.strictEqual(captured[0].request.listen, false);
      assert.deepStrictEqual(captured[0].request.configListenContexts, [
        { dataId: 'd', group: 'g', tenant: 'public', md5: '' },
      ]);
    });

    it('rejects non-200 responses with a typed error preserving fields', async () => {
      const authFailure = createProxy(() => ({
        resultCode: 500,
        errorCode: 403,
        message: 'forbidden',
      }));
      await assert.rejects(
        () =>
          authFailure.proxy.batchListen(
            [{ dataId: 'd', group: 'g', tenant: 'public', md5: 'm1' }],
            true,
          ),
        (error: unknown) =>
          error instanceof NacosAuthError &&
          error.resultCode === 500 &&
          error.errorCode === 403 &&
          error.message.includes('addListener') &&
          error.message.includes('forbidden'),
      );

      const serverFailure = createProxy(() => ({
        resultCode: 500,
        errorCode: 500,
        message: 'server rejected',
      }));
      await assert.rejects(
        () =>
          serverFailure.proxy.batchListen(
            [{ dataId: 'd', group: 'g', tenant: 'public', md5: '' }],
            false,
          ),
        (error: unknown) =>
          error instanceof NacosServerError &&
          !(error instanceof NacosAuthError) &&
          error.resultCode === 500 &&
          error.errorCode === 500 &&
          error.message.includes('removeListener') &&
          error.message.includes('server rejected'),
      );
    });
  });

  describe('push notifications', () => {
    it('acks ConfigChangeNotifyRequest and emits configChanged with resolved tenant', async () => {
      const { proxy, handlers } = createProxy(() => ({ resultCode: 200 }));
      const events: any[] = [];
      proxy.on('configChanged', (evt: any) => events.push(evt));
      const handler = handlers.get('ConfigChangeNotifyRequest');
      assert(handler);

      const ack = await handler!({ dataId: 'd', group: 'g' });

      assert.deepStrictEqual(ack, {
        __type: 'ConfigChangeNotifyResponse',
        resultCode: 200,
        message: 'success',
      });
      assert.deepStrictEqual(events, [{ dataId: 'd', group: 'g', tenant: 'public' }]);

      await handler!({ dataId: 'd2', group: 'g2', tenant: 'tenant-x' });
      assert.deepStrictEqual(events[1], { dataId: 'd2', group: 'g2', tenant: 'tenant-x' });
    });

    it('close removes the ConfigChangeNotifyRequest handler', () => {
      const { proxy, handlers } = createProxy(() => ({ resultCode: 200 }));
      assert(handlers.has('ConfigChangeNotifyRequest'));

      proxy.close();

      assert(!handlers.has('ConfigChangeNotifyRequest'));
    });

    it('CFG-72: acks a push from an old connection epoch without emitting', async () => {
      const { proxy, handlers } = createProxy(() => ({ resultCode: 200 }));
      const events: any[] = [];
      proxy.on('configChanged', (evt: any) => events.push(evt));
      const handler = handlers.get('ConfigChangeNotifyRequest');
      assert(handler);

      const staleAck = await handler!({ dataId: 'd', group: 'g' }, 1);

      assert.deepStrictEqual(staleAck, {
        __type: 'ConfigChangeNotifyResponse',
        resultCode: 200,
        message: 'success',
      });
      assert.deepStrictEqual(events, []);

      await handler!({ dataId: 'd', group: 'g' }, 2);
      assert.deepStrictEqual(events, [{ dataId: 'd', group: 'g', tenant: 'public', epoch: 2 }]);
    });

    it('CFG-72: echoes requestId on normal, stale-epoch and closed ACK paths', async () => {
      const { proxy, handlers } = createProxy(() => ({ resultCode: 200 }));
      const handler = handlers.get('ConfigChangeNotifyRequest');
      assert(handler);

      const normalAck = await handler!({ requestId: 'req-normal', dataId: 'd', group: 'g' }, 2);
      assert.deepStrictEqual(normalAck, {
        __type: 'ConfigChangeNotifyResponse',
        requestId: 'req-normal',
        resultCode: 200,
        message: 'success',
      });

      const staleAck = await handler!({ requestId: 'req-stale', dataId: 'd', group: 'g' }, 1);
      assert.deepStrictEqual(staleAck, {
        __type: 'ConfigChangeNotifyResponse',
        requestId: 'req-stale',
        resultCode: 200,
        message: 'success',
      });

      proxy.close();
      const closedAck = await handler!({ requestId: 'req-closed', dataId: 'd', group: 'g' }, 2);
      assert.deepStrictEqual(closedAck, {
        __type: 'ConfigChangeNotifyResponse',
        requestId: 'req-closed',
        resultCode: 200,
        message: 'success',
      });
    });

    it('CFG-72: reports an observer failure independently and acks even if the error listener throws', async () => {
      const { proxy, handlers } = createProxy(() => ({ resultCode: 200 }));
      const handler = handlers.get('ConfigChangeNotifyRequest');
      assert(handler);
      const observerFailure = new Error('configChanged observer failed');
      const reported: unknown[] = [];
      proxy.on('error', (error: unknown) => reported.push(error));
      proxy.on('error', () => {
        throw new Error('error listener failed');
      });
      proxy.on('configChanged', () => {
        throw observerFailure;
      });

      const ack = await handler!({ requestId: 'req-observer-error', dataId: 'd', group: 'g' }, 2);

      assert.deepStrictEqual(ack, {
        __type: 'ConfigChangeNotifyResponse',
        requestId: 'req-observer-error',
        resultCode: 200,
        message: 'success',
      });
      assert.deepStrictEqual(reported, [observerFailure]);
    });

    it('LC-06 / CFG-75: acks a captured push handler after close without emitting', async () => {
      const { proxy, handlers } = createProxy(() => ({ resultCode: 200 }));
      const events: any[] = [];
      proxy.on('configChanged', (evt: any) => events.push(evt));
      const handler = handlers.get('ConfigChangeNotifyRequest');
      assert(handler);

      proxy.close();
      const ack = await handler!({ dataId: 'd', group: 'g' }, 2);

      assert.deepStrictEqual(ack, {
        __type: 'ConfigChangeNotifyResponse',
        resultCode: 200,
        message: 'success',
      });
      assert.deepStrictEqual(events, []);
    });
  });
});
