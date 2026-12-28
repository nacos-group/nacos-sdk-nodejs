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
  CipherDataKeyMissingError,
  ConfigEncryptionError,
  ConfigEncryptionFilter,
} from '../../../packages/client/src/config';
import { NacosConnectionError } from '../../../packages/client/src/common/errors';
import {
  CONFIG_PERIODIC_CHECK_INTERVAL_MS,
  CONFIG_RETRY_INITIAL_DELAY_MS,
  ConfigPipeline,
  LocalReadInfo,
} from '../../../packages/client/src/config/config_pipeline';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import {
  ControlledConfigTransport,
  ControlledRequest,
} from '../../support/config_controlled_transport';
import { FakeClock, flush } from '../../support/fake_clock';
import { aesEcbEncryptBase64, KmsStub } from '../../support/kms_stub';
import { MemorySnapshot } from '../../support/memory_snapshot';

const noop = { info() {}, warn() {}, error() {} };
const DATA_ID = 'cipher-kms-aes-128-data';

function makePipeline() {
  const transport = new ControlledConfigTransport();
  const snapshot = new MemorySnapshot();
  const namespace = 'public';
  const proxy = new GrpcConfigProxy({ transportClient: transport, namespace, logger: noop });
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const localReads: LocalReadInfo[] = [];
  const pipeline = new ConfigPipeline({
    transport,
    proxy,
    snapshot,
    namespace,
    snapshotKey: (dataId, group) => `${group}/${dataId}`,
    onError: (error) => errors.push(error),
    onLocalRead: (info) => localReads.push(info),
    logger: noop,
    timers: clock,
  });
  return { pipeline, transport, snapshot, clock, errors, localReads };
}

function autoServer(getState: () => { content: string; encryptedDataKey?: string }) {
  return (_message: unknown, type: string): unknown => {
    if (type === 'ConfigBatchListenRequest') {
      return { resultCode: 200, changedConfigs: [] };
    }
    if (type === 'ConfigQueryRequest') {
      const state = getState();
      const response: Record<string, unknown> = {
        resultCode: 200,
        content: state.content,
      };
      if (state.encryptedDataKey !== undefined) {
        response.encryptedDataKey = state.encryptedDataKey;
      }
      return response;
    }
    throw new Error(`unexpected request ${type}`);
  };
}

function countRequests(transport: ControlledConfigTransport, type: string): number {
  return transport.autoRequests.filter((request: ControlledRequest) => request.type === type)
    .length;
}

describe('ConfigEncryptionFilter pipeline integration', () => {
  it('ENC-04: reports a KMS failure as retryable, keeps the delivered version, and recovers without a server update', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const v1 = aesEcbEncryptBase64('v1-secret', dataKey.plaintext, 'aes-128-ecb');
    const v2 = aesEcbEncryptBase64('v2-secret', dataKey.plaintext, 'aes-128-ecb');
    const server = { content: v1, encryptedDataKey: dataKey.ciphertextBlob };
    env.transport.autoRespond = autoServer(() => server);
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, ['v1-secret']);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);

    server.content = v2;
    kms.decryptFailures = 1;
    await env.transport.push({ dataId: DATA_ID, group: 'g', tenant: 'public' });
    await flush();

    assert.deepStrictEqual(received, ['v1-secret'], 'a KMS failure never delivers encrypted v2');
    assert.strictEqual(env.errors.length, 1);
    const failure = env.errors[0];
    assert(failure instanceof ConfigEncryptionError);
    assert.strictEqual(failure.retryable, true);
    assert.strictEqual(kms.decryptCalls.length, 2, 'the reused data key still calls KMS Decrypt');
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 2);

    await env.clock.advance(CONFIG_RETRY_INITIAL_DELAY_MS);
    await flush();

    assert.deepStrictEqual(received, ['v1-secret', 'v2-secret']);
    assert.strictEqual(kms.decryptCalls.length, 3);
    assert.strictEqual(env.errors.length, 1);
    assert.strictEqual(
      countRequests(env.transport, 'ConfigQueryRequest'),
      2,
      'recovery retries the current version without another server query',
    );
  });

  it('ENC-03: treats a missing envelope key as non-retryable until a newer record supplies it', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('v1-secret', dataKey.plaintext, 'aes-128-ecb');
    const server: { content: string; encryptedDataKey?: string } = { content: ciphertext };
    env.transport.autoRespond = autoServer(() => server);
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, []);
    assert.strictEqual(env.errors.length, 1);
    const failure = env.errors[0];
    assert(failure instanceof CipherDataKeyMissingError);
    assert.strictEqual(failure.retryable, false);
    assert.strictEqual(kms.decryptCalls.length, 0);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);

    await env.clock.advance(130000);
    await flush();
    assert.deepStrictEqual(received, []);
    assert.strictEqual(env.errors.length, 1, 'a non-retryable failure is not retried');
    assert.strictEqual(kms.decryptCalls.length, 0);

    server.encryptedDataKey = dataKey.ciphertextBlob;
    await env.transport.push({ dataId: DATA_ID, group: 'g', tenant: 'public' });
    await flush();

    assert.deepStrictEqual(received, ['v1-secret']);
    assert.strictEqual(env.errors.length, 1);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 2);
  });

  it('ENC-05: does not retry a permanent KMS cloud error for the same version', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataId = 'cipher-direct-data';
    const providerFailure = Object.assign(
      new Error('code: 400, InvalidCiphertext request id: req-test'),
      {
        code: 'InvalidCiphertext',
        statusCode: 400,
        data: {
          Code: 'InvalidCiphertext',
          Message: 'invalid ciphertext',
          RequestId: 'req-test',
          statusCode: 400,
        },
      },
    );
    kms.decryptFailures = Number.MAX_SAFE_INTEGER;
    kms.decryptFailure = providerFailure;
    env.transport.autoRespond = autoServer(() => ({ content: 'direct-blob' }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const received: Array<string | null> = [];
    env.pipeline.subscribe(dataId, 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, []);
    assert.strictEqual(env.errors.length, 1);
    const failure = env.errors[0];
    assert(failure instanceof ConfigEncryptionError);
    assert.strictEqual(failure.retryable, false);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);

    await env.clock.advance(CONFIG_RETRY_INITIAL_DELAY_MS);
    await flush();

    assert.deepStrictEqual(received, []);
    assert.strictEqual(env.errors.length, 1);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);
  });

  it('ENC-01: decrypts a snapshot record when the server query fails', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('snapshot-secret', dataKey.plaintext, 'aes-128-ecb');
    env.snapshot.saveSnapshotRecord(`g/${DATA_ID}`, {
      content: ciphertext,
      encryptedDataKey: dataKey.ciphertextBlob,
    });
    env.transport.autoRespond = () => {
      throw new NacosConnectionError('server down');
    };
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));

    assert.strictEqual(await env.pipeline.getConfig(DATA_ID, 'g'), 'snapshot-secret');
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.deepStrictEqual(env.localReads, [
      { dataId: DATA_ID, group: 'g', namespace: 'public', source: 'snapshot' },
    ]);
  });

  it('ENC-04: rejects getConfig on a KMS failure without falling back to the server', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('failover-secret', dataKey.plaintext, 'aes-128-ecb');
    env.snapshot.setFailover(`g/${DATA_ID}`, ciphertext, 1);
    env.snapshot.setFailoverDataKey(`g/${DATA_ID}`, dataKey.ciphertextBlob, 2);
    env.transport.autoRespond = autoServer(() => ({ content: 'server-plain-secret' }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    kms.decryptFailures = 1;

    await assert.rejects(
      () => env.pipeline.getConfig(DATA_ID, 'g'),
      (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === true,
    );
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 0);

    assert.strictEqual(await env.pipeline.getConfig(DATA_ID, 'g'), 'failover-secret');
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 0);
  });

  it('ENC-08: decrypts a failover record with its matching key file and reacts to key-file changes', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('emergency-secret', dataKey.plaintext, 'aes-128-ecb');
    env.transport.autoRespond = autoServer(() => ({ content: 'server-secret' }));
    env.snapshot.setFailover(`g/${DATA_ID}`, ciphertext, 1);
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();

    assert.deepStrictEqual(received, [], 'an envelope failover record without its key fails');
    assert.strictEqual(env.errors.length, 1);
    const missingKey = env.errors[0];
    assert(missingKey instanceof CipherDataKeyMissingError);
    assert.strictEqual(missingKey.retryable, false);
    assert.strictEqual(kms.decryptCalls.length, 0);

    env.snapshot.setFailoverDataKey(`g/${DATA_ID}`, `  ${dataKey.ciphertextBlob}\n`, 10);
    await env.clock.advance(CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await flush();

    assert.deepStrictEqual(received, ['emergency-secret']);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(env.errors.length, 1);

    env.snapshot.removeFailoverDataKey(`g/${DATA_ID}`);
    await env.clock.advance(CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await flush();

    assert.deepStrictEqual(
      received,
      ['emergency-secret'],
      'removing the key never revokes delivery',
    );
    assert.strictEqual(env.errors.length, 2);
    const removedKey = env.errors[1];
    assert(removedKey instanceof CipherDataKeyMissingError);
    assert.strictEqual(removedKey.retryable, false);
  });

  it('ENC-04: getConfig calls KMS again for the same ciphertext and rejects on a later outage', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('cached-secret', dataKey.plaintext, 'aes-128-ecb');
    env.transport.autoRespond = autoServer(() => ({
      content: ciphertext,
      encryptedDataKey: dataKey.ciphertextBlob,
    }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));

    assert.strictEqual(await env.pipeline.getConfig(DATA_ID, 'g'), 'cached-secret');
    assert.strictEqual(kms.decryptCalls.length, 1);

    kms.decryptFailures = 1;
    await assert.rejects(
      () => env.pipeline.getConfig(DATA_ID, 'g'),
      (error: unknown) =>
        error instanceof ConfigEncryptionError &&
        error.retryable === true &&
        error.message.includes('KMS Decrypt failed'),
    );
    assert.strictEqual(kms.decryptCalls.length, 2);
    assert.deepStrictEqual(kms.decryptCalls, [dataKey.ciphertextBlob, dataKey.ciphertextBlob]);
  });

  it('ENC-08: getConfig decrypts an encrypted failover record and rejects when its key is missing', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('failover-secret', dataKey.plaintext, 'aes-128-ecb');
    env.snapshot.setFailover(`g/${DATA_ID}`, ciphertext, 1);
    env.snapshot.setFailoverDataKey(`g/${DATA_ID}`, dataKey.ciphertextBlob, 2);
    env.transport.autoRespond = autoServer(() => ({ content: 'server-plain-secret' }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));

    assert.strictEqual(await env.pipeline.getConfig(DATA_ID, 'g'), 'failover-secret');
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 0);

    env.snapshot.removeFailoverDataKey(`g/${DATA_ID}`);
    await assert.rejects(
      () => env.pipeline.getConfig(DATA_ID, 'g'),
      (error: unknown) => error instanceof CipherDataKeyMissingError && error.retryable === false,
    );
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 0);
  });

  it('ENC-08: decrypts encrypted failover records across server and failover source transitions', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const serverKey1 = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const failoverKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const serverKey2 = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const serverCipher1 = aesEcbEncryptBase64('server-v1', serverKey1.plaintext, 'aes-128-ecb');
    const failoverCipher = aesEcbEncryptBase64('failover-v1', failoverKey.plaintext, 'aes-128-ecb');
    const serverCipher2 = aesEcbEncryptBase64('server-v2', serverKey2.plaintext, 'aes-128-ecb');
    const server = { content: serverCipher1, encryptedDataKey: serverKey1.ciphertextBlob };
    env.transport.autoRespond = autoServer(() => server);
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.deepStrictEqual(received, ['server-v1']);

    env.snapshot.setFailover(`g/${DATA_ID}`, failoverCipher, 10);
    env.snapshot.setFailoverDataKey(`g/${DATA_ID}`, ` ${failoverKey.ciphertextBlob}\n`, 20);
    await env.clock.advance(CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await flush();
    assert.deepStrictEqual(received, ['server-v1', 'failover-v1']);

    server.content = serverCipher2;
    server.encryptedDataKey = serverKey2.ciphertextBlob;
    env.snapshot.removeFailover(`g/${DATA_ID}`);
    env.snapshot.removeFailoverDataKey(`g/${DATA_ID}`);
    await env.clock.advance(CONFIG_PERIODIC_CHECK_INTERVAL_MS);
    await flush();

    assert.deepStrictEqual(received, ['server-v1', 'failover-v1', 'server-v2']);
    assert.deepStrictEqual(kms.decryptCalls, [
      serverKey1.ciphertextBlob,
      failoverKey.ciphertextBlob,
      serverKey2.ciphertextBlob,
    ]);
    assert.deepStrictEqual(env.errors, []);
  });

  it('ENC-04: a newer encrypted version invalidates a pending KMS decrypt', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const firstKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const secondKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const firstCipher = aesEcbEncryptBase64('v1-secret', firstKey.plaintext, 'aes-128-ecb');
    const secondCipher = aesEcbEncryptBase64('v2-secret', secondKey.plaintext, 'aes-128-ecb');
    const server = { content: firstCipher, encryptedDataKey: firstKey.ciphertextBlob };
    env.transport.autoRespond = autoServer(() => server);
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    let releaseFirst!: () => void;
    kms.decryptGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.deepStrictEqual(received, []);

    kms.decryptGate = null;
    server.content = secondCipher;
    server.encryptedDataKey = secondKey.ciphertextBlob;
    await env.transport.push({ dataId: DATA_ID, group: 'g', tenant: 'public' });
    await flush();
    assert.deepStrictEqual(received, ['v2-secret']);
    assert.strictEqual(kms.decryptCalls.length, 2);

    releaseFirst();
    await flush();
    assert.deepStrictEqual(received, ['v2-secret']);
    assert.deepStrictEqual(env.errors, []);
  });

  it('ENC-04: unsubscribing invalidates a pending KMS decrypt and prevents a late delivery', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('late-secret', dataKey.plaintext, 'aes-128-ecb');
    env.transport.autoRespond = autoServer(() => ({
      content: ciphertext,
      encryptedDataKey: dataKey.ciphertextBlob,
    }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    let releaseDecrypt!: () => void;
    kms.decryptGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve;
    });
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(kms.decryptCalls.length, 1);

    env.pipeline.unSubscribe(DATA_ID, 'g');
    releaseDecrypt();
    await flush();
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(env.errors, []);

    await env.clock.advance(61000);
    await flush();
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.deepStrictEqual(received, []);
  });

  it('ENC-04: listener callback retries do not call KMS again while new listeners still decrypt', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('retry-secret', dataKey.plaintext, 'aes-128-ecb');
    env.transport.autoRespond = autoServer(() => ({
      content: ciphertext,
      encryptedDataKey: dataKey.ciphertextBlob,
    }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    const listenerError = new Error('listener rejected');
    let failuresRemaining = 2;
    const flakyCalls: Array<string | null> = [];
    const flakyDelivered: Array<string | null> = [];
    const flaky = (content: string | null) => {
      flakyCalls.push(content);
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        return Promise.reject(listenerError);
      }
      flakyDelivered.push(content);
    };
    const healthyCalls: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', flaky);
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      healthyCalls.push(content);
    });
    await flush();

    assert.deepStrictEqual(flakyCalls, ['retry-secret']);
    assert.deepStrictEqual(flakyDelivered, []);
    assert.deepStrictEqual(healthyCalls, ['retry-secret']);
    assert.deepStrictEqual(env.errors, [listenerError]);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);

    await env.clock.advance(CONFIG_RETRY_INITIAL_DELAY_MS);
    await flush();
    assert.deepStrictEqual(flakyCalls, ['retry-secret', 'retry-secret']);
    assert.deepStrictEqual(flakyDelivered, []);
    assert.deepStrictEqual(healthyCalls, ['retry-secret']);
    assert.deepStrictEqual(env.errors, [listenerError, listenerError]);
    assert.strictEqual(kms.decryptCalls.length, 1);

    await env.clock.advance(2 * CONFIG_RETRY_INITIAL_DELAY_MS);
    await flush();
    assert.deepStrictEqual(flakyCalls, ['retry-secret', 'retry-secret', 'retry-secret']);
    assert.deepStrictEqual(flakyDelivered, ['retry-secret']);
    assert.deepStrictEqual(healthyCalls, ['retry-secret']);
    assert.deepStrictEqual(env.errors, [listenerError, listenerError]);
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);

    const lateCalls: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      lateCalls.push(content);
    });
    await flush();
    assert.deepStrictEqual(lateCalls, ['retry-secret']);
    assert.deepStrictEqual(healthyCalls, ['retry-secret']);
    assert.strictEqual(kms.decryptCalls.length, 2);
    assert.strictEqual(countRequests(env.transport, 'ConfigQueryRequest'), 1);
  });

  it('ENC-04: close invalidates a pending KMS decrypt and closes the KMS client', async () => {
    const env = makePipeline();
    const kms = new KmsStub();
    const dataKey = await kms.generateDataKey('alias/acs/mse', 'AES_128');
    const ciphertext = aesEcbEncryptBase64('late-secret', dataKey.plaintext, 'aes-128-ecb');
    env.transport.autoRespond = autoServer(() => ({
      content: ciphertext,
      encryptedDataKey: dataKey.ciphertextBlob,
    }));
    env.pipeline.addConfigFilter(new ConfigEncryptionFilter({ kmsClient: kms }));
    let releaseDecrypt!: () => void;
    kms.decryptGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve;
    });
    const received: Array<string | null> = [];
    env.pipeline.subscribe(DATA_ID, 'g', (content) => {
      received.push(content);
    });
    await flush();
    assert.strictEqual(kms.decryptCalls.length, 1);

    env.pipeline.close();
    releaseDecrypt();
    await flush();
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(env.errors, []);
    assert.strictEqual(kms.closeCalls, 1);

    await env.clock.advance(61000);
    await flush();
    assert.strictEqual(kms.decryptCalls.length, 1);
    assert.deepStrictEqual(received, []);
  });
});
