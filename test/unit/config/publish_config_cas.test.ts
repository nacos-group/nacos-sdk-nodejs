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

import { ClientWorker } from '../../../packages/client/src/config/client_worker';
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { Snapshot } from '../../../packages/client/src/config/snapshot';
import { HttpAgent } from '../../../packages/client/src/config/http_agent';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { ConfigPipeline } from '../../../packages/client/src/config/config_pipeline';
import { DataClient } from '../../../packages/client/src/config/client';
import {
  NamingTransportClient,
  RpcTransportClient,
} from '../../../packages/client/src/remote/rpc_transport_client';
import { RpcClient, RpcTransport } from '../../../packages/client/src/remote/rpc_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { Payload, PayloadCodec } from '../../../packages/client/src/remote/payload_codec';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { EventEmitter } from 'events';
import { createDefaultConfiguration } from '../../support/config';
import * as path from 'path';
import * as mm from 'mm';
import * as assert from 'assert';
import { NacosAuthError, NacosServerError } from '../../../packages/client/src/common/errors';

const cacheDir = path.join(__dirname, '.cache_cas');

describe('test/publish_config_cas.test.ts', () => {
  afterEach(mm.restore);

  describe('ClientWorker.publishSingle casMd5 (HTTP transport)', () => {
    let client: ClientWorker;

    before(() => {
      const configuration = createDefaultConfiguration({
        serverAddr: '127.0.0.1:8848',
        namespace: '',
        cacheDir,
      });
      const snapshot = new Snapshot({ configuration });
      const serverMgr = new ServerListManager({ configuration });
      const httpAgent = new HttpAgent({ configuration });
      configuration.merge({ snapshot, serverMgr, httpAgent });
      client = new ClientWorker({ configuration });
    });

    it('should pass casMd5 in request headers', async () => {
      let captured: Parameters<HttpAgent['request']>[1];
      mm(
        client.httpAgent,
        'request',
        async (...[_path, options]: Parameters<HttpAgent['request']>) => {
          captured = options;
        },
      );
      const success = await client.publishSingle('cas-data-id', 'cas-group', 'content-v2', {
        casMd5: 'md5-of-v1',
      });
      assert(success === true);
      assert(captured);
      assert(captured.headers);
      assert(captured.data);
      assert(captured.headers.casMd5 === 'md5-of-v1');
      assert(captured.data.dataId === 'cas-data-id');
      assert(captured.data.content === 'content-v2');
      assert(!('casMd5' in captured.data));
    });

    it('should not pass casMd5 when absent', async () => {
      let captured: Parameters<HttpAgent['request']>[1];
      mm(
        client.httpAgent,
        'request',
        async (...[_path, options]: Parameters<HttpAgent['request']>) => {
          captured = options;
        },
      );
      await client.publishSingle('cas-data-id', 'cas-group', 'content-v1');
      assert(captured);
      assert(captured.headers);
      assert(captured.data);
      assert(!('casMd5' in captured.headers));
      assert(!('casMd5' in captured.data));
    });
  });

  describe('GrpcConfigProxy.publishSingle casMd5 (gRPC transport)', () => {
    const capturedRequests: any[] = [];
    let resultCode = 200;
    let errorCode: number | undefined;
    const transportClient: any = {
      request: async (...[request, type]: Parameters<NamingTransportClient['request']>) => {
        capturedRequests.push({ request, type });
        return { resultCode, errorCode };
      },
      registerServerPushHandler: () => {},
      onReconnect: () => {},
    };
    const proxy = new GrpcConfigProxy({
      transportClient,
      namespace: 'public',
      logger: console,
    });

    beforeEach(() => {
      capturedRequests.length = 0;
      resultCode = 200;
      errorCode = undefined;
    });

    it('should set casMd5 on ConfigPublishRequest', async () => {
      const success = await proxy.publishSingle(
        'cas-data-id',
        'cas-group',
        'public',
        { content: 'content-v2' },
        'md5-of-v1',
      );
      assert(success === true);
      assert(capturedRequests.length === 1);
      assert(capturedRequests[0].type === 'ConfigPublishRequest');
      assert(capturedRequests[0].request.casMd5 === 'md5-of-v1');
    });

    it('should not set casMd5 when absent', async () => {
      await proxy.publishSingle('cas-data-id', 'cas-group', 'public', { content: 'content-v1' });
      assert(!('casMd5' in capturedRequests[0].request));
    });

    it('should return false when the server reports an md5 conflict', async () => {
      resultCode = 500;
      errorCode = 20005;
      const success = await proxy.publishSingle(
        'cas-data-id',
        'cas-group',
        'public',
        { content: 'content-v2' },
        'stale-md5',
      );
      assert(success === false);
    });
  });

  describe('DataClient.publishConfigCas', () => {
    let client: DataClient;

    before(() => {
      client = new DataClient({
        serverAddr: '127.0.0.1:8848',
        namespace: '',
        transport: 'http',
      } as any);
    });

    after(() => {
      client.close();
    });

    afterEach(() => {
      (client as any)._pipeline = null;
    });

    it('should throw when casMd5 is missing', async () => {
      await assert.rejects(
        () => client.publishConfigCas('cas-data-id', 'cas-group', 'content', undefined as any),
        /requires casMd5/,
      );
    });

    it('should delegate to pipeline with casMd5 and type', async () => {
      let capturedArgs: Parameters<ConfigPipeline['publishConfigCas']> | undefined;
      (client as any)._pipeline = {
        publishConfigCas: async (...args: Parameters<ConfigPipeline['publishConfigCas']>) => {
          capturedArgs = args;
          return true;
        },
      };
      const success = await client.publishConfigCas(
        'cas-data-id',
        'cas-group',
        'content-v2',
        'md5-of-v1',
        { type: 'properties' } as any,
      );
      assert(success === true);
      assert(capturedArgs);
      assert(capturedArgs[0] === 'cas-data-id');
      assert(capturedArgs[1] === 'cas-group');
      assert(capturedArgs[2] === 'content-v2');
      assert(capturedArgs[3] === 'md5-of-v1');
      assert(capturedArgs[4] === 'properties');
    });

    it('should delegate to worker with casMd5 in options', async () => {
      let capturedOptions: Parameters<ClientWorker['publishConfigCas']>[4];
      mm(client, 'getClient', () => ({
        publishConfigCas: async (
          ...[_dataId, _group, _content, casMd5, options]: Parameters<
            ClientWorker['publishConfigCas']
          >
        ) => {
          capturedOptions = { casMd5, ...options };
          return true;
        },
      }));
      const success = await client.publishConfigCas(
        'cas-data-id',
        'cas-group',
        'content-v2',
        'md5-of-v1',
        { type: 'properties' } as any,
      );
      assert(success === true);
      assert(capturedOptions);
      assert(capturedOptions.casMd5 === 'md5-of-v1');
      assert(capturedOptions.type === 'properties');
    });
  });

  describe('ClientWorker.publishConfigCas conflict (HTTP transport)', () => {
    let client: ClientWorker;

    before(() => {
      const configuration = createDefaultConfiguration({
        serverAddr: '127.0.0.1:8848',
        namespace: '',
        cacheDir,
      });
      const snapshot = new Snapshot({ configuration });
      const serverMgr = new ServerListManager({ configuration });
      const httpAgent = new HttpAgent({ configuration });
      configuration.merge({ snapshot, serverMgr, httpAgent });
      client = new ClientWorker({ configuration });
    });

    it('should return false when server responds 409 (casMd5 mismatched)', async () => {
      const conflictErr: any = new Error(
        '[Client Worker] Nacos server config being modified concurrently',
      );
      conflictErr.name = 'NacosServerConflictError';
      mm(client.httpAgent, 'request', async () => {
        throw conflictErr;
      });
      const success = await client.publishConfigCas(
        'cas-data-id',
        'cas-group',
        'content-v2',
        'stale-md5',
      );
      assert(success === false);
    });

    it('should return false when server responds 500 with cas publish fail body', async () => {
      const casFailErr: any = new Error('Nacos Server Error Status: 500');
      casFailErr.name = 'NacosServerResponseError';
      casFailErr.body = 'caused: Cas publish fail, server md5 may have changed.;';
      mm(client.httpAgent, 'request', async () => {
        throw casFailErr;
      });
      const success = await client.publishConfigCas(
        'cas-data-id',
        'cas-group',
        'content-v2',
        'stale-md5',
      );
      assert(success === false);
    });

    it('should rethrow non-conflict errors', async () => {
      const otherErr: any = new Error('Nacos Server Error Status: 500');
      otherErr.name = 'NacosServerResponseError';
      mm(client.httpAgent, 'request', async () => {
        throw otherErr;
      });
      await assert.rejects(
        () => client.publishConfigCas('cas-data-id', 'cas-group', 'content-v2', 'md5-of-v1'),
        /Status: 500/,
      );
    });
  });

  describe('GrpcConfigProxy error semantics', () => {
    let response: any;
    const transportClient: any = {
      request: async () => response,
      registerServerPushHandler: () => {},
      onReconnect: () => {},
    };
    const proxy = new GrpcConfigProxy({
      transportClient,
      namespace: 'public',
      logger: console,
    });

    afterEach(() => {
      response = undefined;
    });

    it('ERR-01: publishSingle rejects and preserves server fields on failure', async () => {
      response = { resultCode: 500, errorCode: 500, message: 'server rejected' };
      await assert.rejects(
        () => proxy.publishSingle('d', 'g', 'public', { content: 'content' }),
        (error: unknown) =>
          error instanceof NacosServerError &&
          !(error instanceof NacosAuthError) &&
          error.resultCode === 500 &&
          error.errorCode === 500 &&
          error.message.includes('server rejected'),
      );
    });

    it('ERR-08: publishConfigCas rejects non-conflict failures instead of resolving false', async () => {
      response = { resultCode: 500, errorCode: 500, message: 'internal error' };
      await assert.rejects(
        () => proxy.publishSingle('d', 'g', 'public', { content: 'content' }, 'md5'),
        NacosServerError,
      );
    });

    it('publishConfigCas resolves false when the message reports a CAS conflict', async () => {
      response = {
        resultCode: 500,
        errorCode: 500,
        message: 'caused: Cas publish fail, server md5 may have changed.;',
      };
      assert.strictEqual(
        await proxy.publishSingle('d', 'g', 'public', { content: 'content' }, 'md5'),
        false,
      );
    });

    it('ERR-02: remove rejects on a server error', async () => {
      response = { resultCode: 500, errorCode: 500, message: 'server rejected' };
      await assert.rejects(() => proxy.remove('d', 'g', 'public'), NacosServerError);
    });

    it('AUTH-05: authentication failures surface as NacosAuthError', async () => {
      response = { resultCode: 403, errorCode: 403, message: 'forbidden' };
      await assert.rejects(
        () => proxy.publishSingle('d', 'g', 'public', { content: 'content' }),
        NacosAuthError,
      );
      await assert.rejects(() => proxy.remove('d', 'g', 'public'), NacosAuthError);
    });

    it('query rejects failures instead of returning empty data', async () => {
      response = { resultCode: 500, errorCode: 500, message: 'server rejected' };
      await assert.rejects(
        () => proxy.query('d', 'g', 'public'),
        (error: unknown) =>
          error instanceof NacosServerError && error.resultCode === 500 && error.errorCode === 500,
      );
    });

    it('query rejects rejected credentials without falling back', async () => {
      response = { resultCode: 403, errorCode: 403, message: 'forbidden' };
      await assert.rejects(() => proxy.query('d', 'g', 'public'), NacosAuthError);
    });

    it('P3-1: batchListen rejects a typed non-200 batch listen response', async () => {
      response = { resultCode: 500, errorCode: 403, message: 'forbidden' };
      await assert.rejects(
        () => proxy.batchListen([{ dataId: 'd', group: 'g', tenant: 'public', md5: 'md5' }], true),
        (error: unknown) =>
          error instanceof NacosAuthError &&
          error.resultCode === 500 &&
          error.errorCode === 403 &&
          error.message.includes('addListener') &&
          error.message.includes('forbidden'),
      );
    });
  });

  describe('CON-19: CAS retry after an applied write', () => {
    class PublishTransport extends EventEmitter implements RpcTransport {
      attempts = 0;
      private readonly codec = new PayloadCodec();

      async connect(): Promise<void> {}

      async request(payload: Payload): Promise<Payload> {
        this.attempts += 1;
        if (this.attempts === 1) {
          return this.codec.encode(
            { requestId: 'e', resultCode: 500, errorCode: 500, message: 'connection reset' },
            'ErrorResponse',
          );
        }
        return this.codec.encode(
          {
            requestId: 'c',
            resultCode: 500,
            errorCode: 20005,
            message: 'caused: Cas publish fail, server md5 may have changed.;',
          },
          'ConfigPublishResponse',
        );
      }

      streamWrite(): void {}

      close(): void {}
    }

    it('resolves false when an applied CAS write is retried against a stale md5', async () => {
      const common = normalizeCommonOptions({ serverAddr: 'a:8848' });
      const transport = new PublishTransport();
      const rpc = new RpcClient({
        common,
        module: 'config',
        logger: console,
        serverList: new ServerListProvider({ common, logger: console }),
        createGrpcClient: () => transport,
        reconnectBaseDelay: 5000,
        reconnectMaxDelay: 5000,
        healthCheckIdle: 100000,
      });
      await rpc.connect();
      const proxy = new GrpcConfigProxy({
        transportClient: new RpcTransportClient(rpc),
        namespace: 'public',
        logger: console,
      });

      const success = await proxy.publishSingle('d', 'g', 'public', { content: 'content' }, 'md5');

      assert.strictEqual(success, false);
      assert.strictEqual(transport.attempts, 2);
      rpc.close();
    });
  });
});
