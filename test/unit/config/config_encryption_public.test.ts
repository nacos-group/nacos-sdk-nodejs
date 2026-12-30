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
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mm from 'mm';
import {
  ConfigEncryptionError,
  ConfigEncryptionFilter,
  NacosConfigClient,
} from '../../../packages/client/src';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';
import { aesEcbEncryptBase64, KmsStub } from '../../support/kms_stub';

interface FakeTransport {
  request(message: unknown, type: string): Promise<unknown>;
  isConnected(): boolean;
  getServerPushHandler(type: string): ((request: unknown, epoch?: number) => unknown) | undefined;
}

function transportOf(client: NacosConfigClient): FakeTransport {
  return (client as any)._client._grpcTransportClient as FakeTransport;
}

describe('public config client encryption filter wiring', () => {
  afterEach(mm.restore);

  it('ENC-06, ENC-09: encrypts gRPC publish and CAS, decrypts reads and subscriptions, and leaves plain records unchanged', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-encryption-public-'));
    mm(RpcClient.prototype, 'connect', async () => {});
    const kms = new KmsStub();
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'grpc',
      cacheDir,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    client.on('error', () => {
      /* failures are asserted through explicit calls */
    });
    try {
      await client.ready();
      const transport = transportOf(client);
      const dataId = 'cipher-kms-aes-128-public';
      const group = 'DEFAULT_GROUP';
      const store = new Map<string, { content: string; encryptedDataKey?: string }>();
      const publishRequests: Array<{
        dataId?: string;
        casMd5?: string;
        content?: string;
        additionMap?: Record<string, string>;
      }> = [];
      mm(transport, 'request', async (message: unknown, type: string) => {
        if (type === 'ConfigPublishRequest') {
          const request = message as {
            dataId?: string;
            casMd5?: string;
            content?: string;
            additionMap?: Record<string, string>;
          };
          publishRequests.push(request);
          const encryptedDataKey = request.additionMap?.encryptedDataKey;
          store.set(request.dataId ?? '', {
            content: request.content ?? '',
            ...(encryptedDataKey ? { encryptedDataKey } : {}),
          });
          return { resultCode: 200 };
        }
        if (type === 'ConfigQueryRequest') {
          const request = message as { dataId?: string };
          const record = store.get(request.dataId ?? '');
          if (!record) {
            return { resultCode: 500, errorCode: 300, message: 'not exist' };
          }
          return {
            resultCode: 200,
            content: record.content,
            ...(record.encryptedDataKey ? { encryptedDataKey: record.encryptedDataKey } : {}),
          };
        }
        if (type === 'ConfigBatchListenRequest') {
          return { resultCode: 200, changedConfigs: [] };
        }
        throw new Error(`unexpected request ${type}`);
      });
      mm(transport, 'isConnected', () => true);
      client.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));

      assert.strictEqual(
        await client.publishSingle(dataId, group, 'db.password=secret', { type: 'yaml' }),
        true,
      );
      assert.strictEqual(publishRequests.length, 1);
      const first = publishRequests[0];
      assert.strictEqual(first.additionMap?.type, 'yaml');
      assert.strictEqual(first.additionMap?.encryptedDataKey, 'edk-AES_128-1');
      assert.strictEqual(
        first.content,
        aesEcbEncryptBase64('db.password=secret', kms.keys.get('edk-AES_128-1')!, 'aes-128-ecb'),
      );
      assert.strictEqual(await client.getConfig(dataId, group), 'db.password=secret');

      assert.strictEqual(
        await client.publishConfigCas(dataId, group, 'db.password=rotated', 'expected-md5'),
        true,
      );
      const second = publishRequests[1];
      assert.strictEqual(second.casMd5, 'expected-md5');
      assert.strictEqual(second.additionMap?.encryptedDataKey, 'edk-AES_128-2');
      assert.strictEqual(
        second.content,
        aesEcbEncryptBase64('db.password=rotated', kms.keys.get('edk-AES_128-2')!, 'aes-128-ecb'),
      );

      const deliveries: Array<string | null> = [];
      let resolveFirst!: (value: string | null) => void;
      let resolveSecond!: (value: string | null) => void;
      const firstDelivery = new Promise<string | null>((resolve) => {
        resolveFirst = resolve;
      });
      const secondDelivery = new Promise<string | null>((resolve) => {
        resolveSecond = resolve;
      });
      client.subscribe({ dataId, group }, (content) => {
        deliveries.push(content);
        if (deliveries.length === 1) resolveFirst(content);
        if (deliveries.length === 2) resolveSecond(content);
      });
      assert.strictEqual(await firstDelivery, 'db.password=rotated');

      assert.strictEqual(await client.publishSingle(dataId, group, 'final=value'), true);
      const handler = transport.getServerPushHandler('ConfigChangeNotifyRequest');
      assert(handler, 'expected the pipeline to register a push handler');
      await handler({ dataId, group, tenant: 'public' });
      assert.strictEqual(await secondDelivery, 'final=value');
      assert.deepStrictEqual(deliveries, ['db.password=rotated', 'final=value']);

      const plainDataId = 'plain-public-data';
      assert.strictEqual(await client.publishSingle(plainDataId, group, 'plain=value'), true);
      const plainPublish = publishRequests[publishRequests.length - 1];
      assert.strictEqual(plainPublish.content, 'plain=value');
      assert.strictEqual(plainPublish.additionMap?.encryptedDataKey, '');
      assert.strictEqual(await client.getConfig(plainDataId, group), 'plain=value');
      assert.strictEqual(kms.generateDataKeyCalls.length, 3);
      assert.strictEqual(kms.encryptCalls.length, 0);

      const providerFailure = new Error('KMS generateDataKey unavailable');
      kms.generateDataKeyFailures = 1;
      kms.generateDataKeyFailure = providerFailure;
      const requestCount = publishRequests.length;
      await assert.rejects(
        () => client.publishSingle(dataId, group, 'never-written'),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, true);
          assert.strictEqual(error.cause, providerFailure);
          return true;
        },
      );
      assert.strictEqual(publishRequests.length, requestCount);

      client.close();
      assert.strictEqual(kms.closeCalls, 1);
      client.close();
      assert.strictEqual(kms.closeCalls, 1);
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  it('ENC-05, ENC-06: blank KMS provider output rejects publish and CAS before any write and keeps the previous value readable', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nacos-encryption-public-'));
    mm(RpcClient.prototype, 'connect', async () => {});
    const kms = new KmsStub();
    const client = new NacosConfigClient({
      serverAddr: '127.0.0.1:8848',
      transport: 'grpc',
      cacheDir,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    client.on('error', () => {
      /* failures are asserted through explicit calls */
    });
    try {
      await client.ready();
      const transport = transportOf(client);
      const dataId = 'cipher-kms-aes-128-public-blank';
      const group = 'DEFAULT_GROUP';
      const store = new Map<string, { content: string; encryptedDataKey?: string }>();
      const publishRequests: unknown[] = [];
      mm(transport, 'request', async (message: unknown, type: string) => {
        if (type === 'ConfigPublishRequest') {
          const request = message as {
            dataId?: string;
            content?: string;
            additionMap?: Record<string, string>;
          };
          publishRequests.push(request);
          const encryptedDataKey = request.additionMap?.encryptedDataKey;
          store.set(request.dataId ?? '', {
            content: request.content ?? '',
            ...(encryptedDataKey ? { encryptedDataKey } : {}),
          });
          return { resultCode: 200 };
        }
        if (type === 'ConfigQueryRequest') {
          const request = message as { dataId?: string };
          const record = store.get(request.dataId ?? '');
          if (!record) {
            return { resultCode: 500, errorCode: 300, message: 'not exist' };
          }
          return {
            resultCode: 200,
            content: record.content,
            ...(record.encryptedDataKey ? { encryptedDataKey: record.encryptedDataKey } : {}),
          };
        }
        if (type === 'ConfigBatchListenRequest') {
          return { resultCode: 200, changedConfigs: [] };
        }
        throw new Error(`unexpected request ${type}`);
      });
      mm(transport, 'isConnected', () => true);
      client.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));

      assert.strictEqual(await client.publishSingle(dataId, group, 'previous=value'), true);
      assert.strictEqual(publishRequests.length, 1);

      const validKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
      kms.generateDataKeyOverride = async () => ({
        plaintext: validKey.plaintext,
        ciphertextBlob: ' \t\u3000',
      });
      const isBlankProviderError = (error: unknown) =>
        error instanceof ConfigEncryptionError && error.retryable === false;

      await assert.rejects(
        () => client.publishSingle(dataId, group, 'overwrite=envelope'),
        isBlankProviderError,
      );
      assert.strictEqual(publishRequests.length, 1);
      assert.strictEqual(await client.getConfig(dataId, group), 'previous=value');

      await assert.rejects(
        () => client.publishConfigCas(dataId, group, 'overwrite=cas', 'expected-md5'),
        isBlankProviderError,
      );
      assert.strictEqual(publishRequests.length, 1);
      assert.strictEqual(await client.getConfig(dataId, group), 'previous=value');

      kms.encryptOverride = async () => '\u3000 \n';
      await assert.rejects(
        () => client.publishSingle('cipher-direct-public-blank', group, 'overwrite=direct'),
        isBlankProviderError,
      );
      assert.strictEqual(publishRequests.length, 1);
      assert.strictEqual(await client.getConfig(dataId, group), 'previous=value');
    } finally {
      client.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });
});
