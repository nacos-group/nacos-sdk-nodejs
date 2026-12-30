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
import * as crypto from 'crypto';
import * as mm from 'mm';
import {
  AliyunKmsClient,
  CipherDataKeyMissingError,
  ConfigEncryptionError,
  ConfigEncryptionFilter,
} from '../../../packages/client/src/config';
import type {
  ConfigEncryptionFilterOptions,
  ConfigFilterContext,
  IKmsClient,
  KmsClientFactory,
} from '../../../packages/client/src/config';
import { NacosError } from '../../../packages/client/src/common/errors';

class FakeKmsClient implements IKmsClient {
  private readonly store = new Map<string, string>();
  generateDataKeyCalls: Array<{ keyId: string; keySpec: string }> = [];
  decryptCalls: string[] = [];
  encryptCalls: Array<{ plaintext: string; keyId?: string }> = [];
  describeKeyCalls: string[] = [];
  setDeletionProtectionCalls: string[] = [];
  closeCalls = 0;
  decryptFailures = 0;
  decryptFailure: unknown = null;
  protectionFailure: unknown = null;
  protectionGate: Promise<void> | null = null;
  decryptGate: Promise<void> | null = null;

  async generateDataKey(
    keyId: string,
    keySpec: string,
  ): Promise<{ plaintext: string; ciphertextBlob: string }> {
    this.generateDataKeyCalls.push({ keyId, keySpec });
    const byteLength = keySpec === 'AES_256' ? 32 : 16;
    const plaintext = Buffer.alloc(byteLength, this.generateDataKeyCalls.length).toString('base64');
    const ciphertextBlob = `edk-${keySpec}-${this.generateDataKeyCalls.length}`;
    this.store.set(ciphertextBlob, plaintext);
    return { plaintext, ciphertextBlob };
  }

  async encrypt(plaintext: string, keyId?: string): Promise<string> {
    this.encryptCalls.push({ plaintext, keyId });
    const ciphertextBlob = `direct-${this.encryptCalls.length}`;
    this.store.set(ciphertextBlob, plaintext);
    return ciphertextBlob;
  }

  async decrypt(ciphertextBlob: string): Promise<string> {
    this.decryptCalls.push(ciphertextBlob);
    if (this.decryptGate) {
      await this.decryptGate;
    }
    if (this.decryptFailures > 0) {
      this.decryptFailures -= 1;
      throw this.decryptFailure ?? new Error('KMS unavailable');
    }
    const plaintext = this.store.get(ciphertextBlob);
    if (plaintext === undefined) {
      throw new Error(`FakeKmsClient: unknown ciphertextBlob ${ciphertextBlob}`);
    }
    return plaintext;
  }

  async describeKey(keyId: string): Promise<{ keyMetadata: { arn: string; keyId: string } }> {
    this.describeKeyCalls.push(keyId);
    return { keyMetadata: { arn: `acs:kms:::key/${keyId}`, keyId } };
  }

  async setDeletionProtection(keyId: string): Promise<void> {
    if (this.protectionGate) {
      await this.protectionGate;
    }
    this.setDeletionProtectionCalls.push(keyId);
    if (this.protectionFailure) {
      throw this.protectionFailure;
    }
  }

  close(): void {
    this.closeCalls += 1;
  }
}

function aesEcbEncrypt(plaintext: string, base64Key: string, algorithm: string): string {
  const key = Buffer.from(base64Key, 'base64');
  const cipher = crypto.createCipheriv(algorithm, key, null);
  return Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]).toString(
    'base64',
  );
}

function responseContext(
  dataId: string,
  content: string,
  encryptedDataKey?: string,
  source: ConfigFilterContext['source'] = 'server',
): ConfigFilterContext {
  const ctx: ConfigFilterContext = {
    dataId,
    group: 'DEFAULT_GROUP',
    namespace: 'public',
    source,
    content,
    signal: new AbortController().signal,
  };
  if (encryptedDataKey !== undefined) {
    ctx.encryptedDataKey = encryptedDataKey;
  }
  return ctx;
}

function publishContext(dataId: string, content: string): ConfigFilterContext {
  return {
    dataId,
    group: 'DEFAULT_GROUP',
    namespace: 'public',
    content,
    signal: new AbortController().signal,
  };
}

async function encryptContent(
  filter: ConfigEncryptionFilter,
  dataId: string,
  content: string,
): Promise<{ content: string; encryptedDataKey?: string }> {
  const ctx = publishContext(dataId, content);
  await filter.onPublish!(ctx);
  return ctx.encryptedDataKey !== undefined
    ? { content: ctx.content, encryptedDataKey: ctx.encryptedDataKey }
    : { content: ctx.content };
}

async function decryptContent(
  filter: ConfigEncryptionFilter,
  dataId: string,
  content: string,
  encryptedDataKey?: string,
  source: ConfigFilterContext['source'] = 'server',
): Promise<string> {
  const ctx = responseContext(dataId, content, encryptedDataKey, source);
  await filter.onResponse!(ctx);
  return ctx.content;
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function withFakeTimers<T>(
  run: (timers: { active: () => unknown[] }) => Promise<T>,
): Promise<T> {
  const scheduled: Array<{ cleared: boolean }> = [];
  mm(global as any, 'setTimeout', (_callback: () => void, _ms: number) => {
    const timer = { cleared: false };
    scheduled.push(timer);
    return timer;
  });
  mm(global as any, 'clearTimeout', (timer: { cleared?: boolean } | undefined) => {
    if (timer) timer.cleared = true;
  });
  try {
    return await run({ active: () => scheduled.filter((timer) => !timer.cleared) });
  } finally {
    mm.restore();
  }
}

function newFilter(
  kmsClient: IKmsClient,
  options: ConfigEncryptionFilterOptions = {},
): ConfigEncryptionFilter {
  return new ConfigEncryptionFilter({ ...options, kmsClient });
}

describe('ConfigEncryptionFilter', () => {
  afterEach(mm.restore);

  describe('envelope formats (ENC-01)', () => {
    it('has the public name and order required by the config pipeline', () => {
      const filter = new ConfigEncryptionFilter({ kmsClient: new FakeKmsClient() });
      assert.strictEqual(filter.name, 'config-encryption');
      assert.strictEqual(filter.order, 0);
    });

    it('ENC-01: round-trips AES-128 content with the KMS data key and ciphertextBlob', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const dataId = 'cipher-kms-aes-128-app';
      const plaintext = 'db.password=s3cr3t 你好';

      const encrypted = await encryptContent(filter, dataId, plaintext);

      assert.notStrictEqual(encrypted.content, plaintext);
      assert.strictEqual(encrypted.encryptedDataKey, 'edk-AES_128-1');
      assert.deepStrictEqual(kms.generateDataKeyCalls, [
        { keyId: 'alias/acs/mse', keySpec: 'AES_128' },
      ]);
      assert.strictEqual(
        encrypted.content,
        aesEcbEncrypt(plaintext, Buffer.alloc(16, 1).toString('base64'), 'aes-128-ecb'),
      );
      assert.strictEqual(
        await decryptContent(filter, dataId, encrypted.content, encrypted.encryptedDataKey),
        plaintext,
      );
      assert.deepStrictEqual(kms.decryptCalls, ['edk-AES_128-1']);
    });

    it('ENC-01: preserves a leading UTF-8 BOM in envelope plaintext', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const dataId = 'cipher-kms-aes-128-bom';
      const plaintext = '\ufeffapp.name=nacos';

      const encrypted = await encryptContent(filter, dataId, plaintext);
      assert.strictEqual(
        encrypted.content,
        aesEcbEncrypt(plaintext, Buffer.alloc(16, 1).toString('base64'), 'aes-128-ecb'),
      );
      assert.strictEqual(
        await decryptContent(filter, dataId, encrypted.content, encrypted.encryptedDataKey),
        plaintext,
      );
    });

    it('ENC-01: round-trips multi-block AES-256 content', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const dataId = 'cipher-kms-aes-256-app';
      const plaintext = 'a-longer-secret-value-to-span-multiple-aes-blocks-1234567890';

      const encrypted = await encryptContent(filter, dataId, plaintext);

      assert.strictEqual(encrypted.encryptedDataKey, 'edk-AES_256-1');
      assert.deepStrictEqual(kms.generateDataKeyCalls, [
        { keyId: 'alias/acs/mse', keySpec: 'AES_256' },
      ]);
      assert.strictEqual(
        encrypted.content,
        aesEcbEncrypt(plaintext, Buffer.alloc(32, 1).toString('base64'), 'aes-256-ecb'),
      );
      assert.strictEqual(
        await decryptContent(filter, dataId, encrypted.content, encrypted.encryptedDataKey),
        plaintext,
      );
    });

    it('ENC-01: always encrypts content as UTF-8 regardless of defaultEncoding', async () => {
      const utf8Filter = newFilter(new FakeKmsClient(), { defaultEncoding: 'utf8' });
      const gbkFilter = newFilter(new FakeKmsClient(), { defaultEncoding: 'gbk' });
      const plaintext = 'db.password=中文密钥';

      const utf8 = await encryptContent(utf8Filter, 'cipher-kms-aes-128-encoding', plaintext);
      const gbk = await encryptContent(gbkFilter, 'cipher-kms-aes-128-encoding', plaintext);

      assert.strictEqual(gbk.content, utf8.content);
      assert.strictEqual(
        utf8.content,
        aesEcbEncrypt(plaintext, Buffer.alloc(16, 1).toString('base64'), 'aes-128-ecb'),
      );
      assert.strictEqual(
        await decryptContent(
          gbkFilter,
          'cipher-kms-aes-128-encoding',
          utf8.content,
          utf8.encryptedDataKey,
        ),
        plaintext,
      );
    });

    it('ENC-01: honors a custom kmsKeyId and passes it to every operation', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms, { kmsKeyId: 'alias/my-cmk' });

      const encrypted = await encryptContent(filter, 'cipher-kms-aes-128-app', 'value');

      assert.strictEqual(kms.generateDataKeyCalls[0].keyId, 'alias/my-cmk');
      assert.strictEqual(
        await decryptContent(
          filter,
          'cipher-kms-aes-128-app',
          encrypted.content,
          encrypted.encryptedDataKey,
        ),
        'value',
      );
      const direct = await encryptContent(filter, 'cipher-myapp', 'secret');
      assert.strictEqual(kms.encryptCalls[0].keyId, 'alias/my-cmk');
      await decryptContent(filter, 'cipher-myapp', direct.content);
      assert.strictEqual(kms.encryptCalls[0].keyId, 'alias/my-cmk');
    });
  });

  describe('direct format (ENC-02)', () => {
    it('ENC-02: encrypts and decrypts raw content through KMS without a data key', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      const encrypted = await encryptContent(filter, 'cipher-myapp', 'secret-value');

      assert.strictEqual(kms.encryptCalls.length, 1);
      assert.strictEqual(kms.encryptCalls[0].plaintext, 'secret-value');
      assert.notStrictEqual(
        kms.encryptCalls[0].plaintext,
        Buffer.from('secret-value').toString('base64'),
      );
      assert.strictEqual(kms.generateDataKeyCalls.length, 0);
      assert.strictEqual(encrypted.encryptedDataKey, undefined);
      assert.strictEqual('encryptedDataKey' in encrypted, false);

      assert.strictEqual(
        await decryptContent(filter, 'cipher-myapp', encrypted.content),
        'secret-value',
      );
      assert.deepStrictEqual(kms.decryptCalls, ['direct-1']);
    });

    it('ENC-02, ENC-07: decrypts direct ciphertext written by another SDK without decoding the plaintext', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const blob = await kms.encrypt('secret-value');

      assert.strictEqual(await decryptContent(filter, 'cipher-myapp', blob), 'secret-value');
    });
  });

  describe('pass-through (ENC-09)', () => {
    it('ENC-09: leaves non-cipher dataIds unchanged on publish and response without KMS calls', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      const published = await encryptContent(filter, 'plain-data-id', 'secret=value');
      assert.strictEqual(published.content, 'secret=value');
      assert.strictEqual(published.encryptedDataKey, undefined);
      assert.strictEqual(
        await decryptContent(filter, 'plain-data-id', 'secret=value'),
        'secret=value',
      );
      assert.strictEqual(await decryptContent(filter, '', 'secret=value'), 'secret=value');
      assert.strictEqual(kms.generateDataKeyCalls.length, 0);
      assert.strictEqual(kms.encryptCalls.length, 0);
      assert.strictEqual(kms.decryptCalls.length, 0);
    });

    it('ENC-09: leaves empty and whitespace-only cipher content unchanged without KMS calls', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      for (const blank of ['', ' ', '\n\t ', '\u001c\u001f ']) {
        const published = await encryptContent(filter, 'cipher-kms-aes-128-blank', blank);
        assert.strictEqual(published.content, blank);
        assert.strictEqual(published.encryptedDataKey, undefined);
        assert.strictEqual(
          await decryptContent(filter, 'cipher-kms-aes-128-blank', blank, 'edk-ignored'),
          blank,
        );
        assert.strictEqual(await decryptContent(filter, 'cipher-direct', blank), blank);
      }
      assert.strictEqual(kms.generateDataKeyCalls.length, 0);
      assert.strictEqual(kms.encryptCalls.length, 0);
      assert.strictEqual(kms.decryptCalls.length, 0);
    });

    it('ENC-09: follows Java StringUtils.isBlank semantics for non-breaking space and BOM content', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const content = ['\u00a0', '\u2007', '\ufeff'];

      for (const value of content) {
        const published = await encryptContent(filter, 'cipher-direct', value);
        assert.strictEqual(await decryptContent(filter, 'cipher-direct', published.content), value);
      }
      assert.deepStrictEqual(
        kms.encryptCalls.map((call) => call.plaintext),
        content,
      );
    });
  });

  describe('missing envelope data key (ENC-03)', () => {
    it('ENC-03: fails as a non-retryable CipherDataKeyMissingError without calling KMS', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      await assert.rejects(
        () => decryptContent(filter, 'cipher-kms-aes-128-no-edk', 'ciphertext-without-key'),
        (error: unknown) => {
          assert(error instanceof CipherDataKeyMissingError);
          assert(error instanceof ConfigEncryptionError);
          assert(error instanceof NacosError);
          assert.strictEqual(error.retryable, false);
          assert.strictEqual(error.code, 'NACOS_ENCRYPTION_ERROR');
          assert(/encryptedDataKey is missing/i.test(error.message));
          return true;
        },
      );
      assert.strictEqual(kms.decryptCalls.length, 0);
    });

    it('ENC-03: treats a blank encryptedDataKey as missing', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const ciphertext = Buffer.alloc(16).toString('base64');

      for (const blank of ['', ' ', '\u001c ']) {
        await assert.rejects(
          () => decryptContent(filter, 'cipher-kms-aes-256-no-edk', ciphertext, blank),
          CipherDataKeyMissingError,
        );
      }
      assert.strictEqual(kms.decryptCalls.length, 0);
    });

    it('ENC-03: treats non-breaking space and BOM encryptedDataKey as non-blank', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const ciphertext = Buffer.alloc(16).toString('base64');

      for (const key of ['\u00a0', '\ufeff']) {
        await assert.rejects(
          () => decryptContent(filter, 'cipher-kms-aes-128-edk', ciphertext, key),
          (error: unknown) => !(error instanceof CipherDataKeyMissingError),
        );
      }
      assert.deepStrictEqual(kms.decryptCalls, ['\u00a0', '\ufeff']);
    });
  });

  describe('no data-key cache (ENC-04)', () => {
    it('ENC-04: calls KMS decrypt for every envelope read of the same ciphertext', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const encrypted = await encryptContent(filter, 'cipher-kms-aes-128-cached', 'v1');

      assert.strictEqual(
        await decryptContent(
          filter,
          'cipher-kms-aes-128-cached',
          encrypted.content,
          encrypted.encryptedDataKey,
        ),
        'v1',
      );
      assert.strictEqual(
        await decryptContent(
          filter,
          'cipher-kms-aes-128-cached',
          encrypted.content,
          encrypted.encryptedDataKey,
        ),
        'v1',
      );
      assert.deepStrictEqual(kms.decryptCalls, ['edk-AES_128-1', 'edk-AES_128-1']);
    });

    it('ENC-04: calls KMS decrypt for new ciphertext that reuses an encryptedDataKey', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const { plaintext, ciphertextBlob } = await kms.generateDataKey('alias/acs/mse', 'AES_256');
      const first = aesEcbEncrypt('v1', plaintext, 'aes-256-ecb');
      const second = aesEcbEncrypt('v2', plaintext, 'aes-256-ecb');

      assert.strictEqual(
        await decryptContent(filter, 'cipher-kms-aes-256-reuse', first, ciphertextBlob),
        'v1',
      );
      assert.strictEqual(
        await decryptContent(filter, 'cipher-kms-aes-256-reuse', second, ciphertextBlob),
        'v2',
      );
      assert.deepStrictEqual(kms.decryptCalls, [ciphertextBlob, ciphertextBlob]);
    });

    it('ENC-04: does not let a previously used key hide a later KMS failure for the same payload', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const encrypted = await encryptContent(filter, 'cipher-kms-aes-128-flaky', 'v1');
      assert.strictEqual(
        await decryptContent(
          filter,
          'cipher-kms-aes-128-flaky',
          encrypted.content,
          encrypted.encryptedDataKey,
        ),
        'v1',
      );

      kms.decryptFailures = 1;
      await assert.rejects(
        () =>
          decryptContent(
            filter,
            'cipher-kms-aes-128-flaky',
            encrypted.content,
            encrypted.encryptedDataKey,
          ),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, true);
          return true;
        },
      );
      assert.strictEqual(kms.decryptCalls.length, 2);
    });
  });

  describe('failure classification (ENC-04, ENC-05)', () => {
    it('ENC-04: classifies a KMS outage as retryable and preserves the provider error as cause', async () => {
      const kms = new FakeKmsClient();
      const providerFailure = new Error('KMS unavailable');
      kms.decryptFailures = 1;
      kms.decryptFailure = providerFailure;
      const filter = newFilter(kms);

      await assert.rejects(
        () => decryptContent(filter, 'cipher-myapp', 'blob'),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, true);
          assert.strictEqual(error.cause, providerFailure);
          return true;
        },
      );
    });

    it('ENC-04: preserves an explicit retryable flag reported by a provider', async () => {
      const kms = new FakeKmsClient();
      kms.decryptFailures = 1;
      const explicit = Object.assign(new Error('throttled'), { retryable: false });
      kms.decryptFailure = explicit;
      const filter = newFilter(kms);

      await assert.rejects(
        () => decryptContent(filter, 'cipher-myapp', 'blob'),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, false);
          assert.strictEqual(error.cause, explicit);
          return true;
        },
      );
    });

    it('ENC-05: converts an unprintable null-prototype provider failure using its provider code', async () => {
      const kms = new FakeKmsClient();
      const failure = Object.create(null) as { code: string };
      failure.code = 'InvalidKey.NotFound';
      kms.decryptFailures = 1;
      kms.decryptFailure = failure;
      const filter = newFilter(kms);

      await assert.rejects(
        () => decryptContent(filter, 'cipher-myapp', 'blob'),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, false);
          assert.strictEqual(error.cause, failure);
          return true;
        },
      );
    });

    it('ENC-05: classifies a permanent KMS cloud error as non-retryable from its SDK shape', async () => {
      const kms = new FakeKmsClient();
      const providerFailure = Object.assign(
        new Error('code: 400, InvalidCiphertext request id: req'),
        {
          code: 'InvalidCiphertext',
          statusCode: 400,
          data: {
            Code: 'InvalidCiphertext',
            Message: 'invalid ciphertext',
            RequestId: 'req',
            statusCode: 400,
          },
        },
      );
      kms.decryptFailures = 1;
      kms.decryptFailure = providerFailure;
      const filter = newFilter(kms);

      await assert.rejects(
        () => decryptContent(filter, 'cipher-myapp', 'blob'),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, false);
          assert.strictEqual(error.cause, providerFailure);
          return true;
        },
      );
    });

    it('ENC-05: skips blank and non-string code candidates before classifying a permanent error', async () => {
      const cases: Array<Record<string, unknown>> = [
        { code: '   ', Code: 'InvalidCiphertext' },
        { code: 400, Code: 'InvalidCiphertext' },
        { code: '   ', data: { code: 'InvalidCiphertext' } },
        { code: 400, Code: '', data: { Code: 'InvalidCiphertext' } },
      ];
      for (const fields of cases) {
        const kms = new FakeKmsClient();
        const failure = Object.assign(new Error('provider failure'), fields);
        kms.decryptFailures = 1;
        kms.decryptFailure = failure;

        await assert.rejects(
          () => decryptContent(newFilter(kms), 'cipher-myapp', 'blob'),
          (error: unknown) => {
            assert(error instanceof ConfigEncryptionError);
            assert.strictEqual(error.retryable, false);
            assert.strictEqual(error.cause, failure);
            return true;
          },
        );
      }
    });

    it('ENC-05: classifies malformed ciphertext as non-retryable without calling KMS', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      for (const malformed of ['not base64!', 'abc', 'AAAA']) {
        await assert.rejects(
          () => decryptContent(filter, 'cipher-kms-aes-128-bad', malformed, 'edk-1'),
          (error: unknown) => {
            assert(error instanceof ConfigEncryptionError);
            assert.strictEqual(error.retryable, false);
            assert(!(error instanceof CipherDataKeyMissingError));
            return true;
          },
          malformed,
        );
      }
      assert.strictEqual(kms.decryptCalls.length, 0);
    });

    it('ENC-05: classifies a malformed decrypted data key as non-retryable', async () => {
      const kms = new FakeKmsClient();
      kms.decryptFailure = null;
      const filter = newFilter(kms);
      const cases = [
        { label: 'bad base64', plaintext: 'not base64!' },
        { label: 'AES-128 key of 32 bytes', plaintext: Buffer.alloc(32, 1).toString('base64') },
        { label: 'AES-256 key of 16 bytes', plaintext: Buffer.alloc(16, 1).toString('base64') },
        { label: 'empty data key', plaintext: '' },
      ];
      for (const testCase of cases) {
        (kms as any).store.set('edk-case', testCase.plaintext);
        const dataId =
          testCase.label === 'AES-256 key of 16 bytes'
            ? 'cipher-kms-aes-256-case'
            : 'cipher-kms-aes-128-case';
        const content = Buffer.alloc(16, 2).toString('base64');
        await assert.rejects(
          () => decryptContent(filter, dataId, content, 'edk-case'),
          (error: unknown) => {
            assert(error instanceof ConfigEncryptionError, testCase.label);
            assert.strictEqual(error.retryable, false, testCase.label);
            return true;
          },
        );
      }
    });

    it('ENC-05: classifies malformed AES ciphertext padding and invalid UTF-8 as non-retryable', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const dataKey = Buffer.alloc(16, 5).toString('base64');
      (kms as any).store.set('edk-aes', dataKey);

      const badPadding = Buffer.alloc(16, 0).toString('base64');
      await assert.rejects(
        () => decryptContent(filter, 'cipher-kms-aes-128-bad-pad', badPadding, 'edk-aes'),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
      );

      const invalidUtf8 = crypto.createCipheriv(
        'aes-128-ecb',
        Buffer.from(dataKey, 'base64'),
        null,
      );
      const ciphertext = Buffer.concat([
        invalidUtf8.update(Buffer.from([0xff, 0xfe, 0xfd])),
        invalidUtf8.final(),
      ]).toString('base64');
      await assert.rejects(
        () => decryptContent(filter, 'cipher-kms-aes-128-bad-utf8', ciphertext, 'edk-aes'),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
      );
    });

    it('ENC-05: classifies missing KMS configuration and unsupported client-key options as non-retryable', async () => {
      const kms = new FakeKmsClient();
      kms.decryptFailures = 1;
      kms.decryptFailure = Object.assign(new Error('configuration missing'), { retryable: false });
      await assert.rejects(
        () => newFilter(kms).onResponse!(responseContext('cipher-myapp', 'blob')),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
      );

      const aliyun = new AliyunKmsClient({
        accessKey: 'ak',
        secretKey: 'sk',
        kmsClientKeyContent: '{"KeyId":"fake"}',
        kmsPassword: 'fake',
      });
      await assert.rejects(
        () => aliyun.decrypt('blob'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /kmsClientFactory/.test(error.message),
      );

      const passwordOnly = new AliyunKmsClient({
        accessKey: 'ak',
        secretKey: 'sk',
        kmsPassword: 'fake',
      });
      await assert.rejects(
        () => passwordOnly.decrypt('blob'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /kmsClientFactory/.test(error.message),
      );
    });
  });

  describe('publish (ENC-06)', () => {
    it('ENC-06: sets encryptedDataKey on envelope publish and leaves it unset for direct publish', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      const envelope = await encryptContent(filter, 'cipher-kms-aes-128-publish', 'secret');
      assert.strictEqual(envelope.encryptedDataKey, 'edk-AES_128-1');
      assert.notStrictEqual(envelope.content, 'secret');

      const direct = await encryptContent(filter, 'cipher-publish', 'secret');
      assert.strictEqual(direct.encryptedDataKey, undefined);
      assert.strictEqual('encryptedDataKey' in direct, false);
    });

    it('ENC-06: propagates a KMS failure from publish without retrying', async () => {
      const kms = new FakeKmsClient();
      const generateFailure = new Error('KMS generateDataKey unavailable');
      kms.generateDataKey = async () => {
        throw generateFailure;
      };
      const filter = newFilter(kms);

      await assert.rejects(
        () => filter.onPublish!(publishContext('cipher-kms-aes-128-publish', 'secret')),
        (error: unknown) => {
          assert(error instanceof ConfigEncryptionError);
          assert.strictEqual(error.retryable, true);
          assert.strictEqual(error.cause, generateFailure);
          return true;
        },
      );
    });

    it('ENC-05, ENC-06: classifies malformed KMS encrypt output as non-retryable', async () => {
      const kms = new FakeKmsClient();
      kms.encrypt = async () => '';
      const filter = newFilter(kms);

      await assert.rejects(
        () => filter.onPublish!(publishContext('cipher-publish', 'secret')),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
      );
    });

    it('ENC-05, ENC-06: rejects Java-blank KMS GenerateDataKey and Encrypt outputs without writing', async () => {
      for (const blank of [' ', '\t\n', '\u001c', '\u3000']) {
        const kms = new FakeKmsClient();
        const valid = await kms.generateDataKey('alias/acs/mse', 'AES_128');
        kms.generateDataKey = async () => ({
          plaintext: valid.plaintext,
          ciphertextBlob: blank,
        });
        const envelope = publishContext('cipher-kms-aes-128-blank-edk', 'secret');
        await assert.rejects(
          () => newFilter(kms).onPublish!(envelope),
          (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
        );
        assert.strictEqual(envelope.content, 'secret');
        assert.strictEqual('encryptedDataKey' in envelope, false);

        const directKms = new FakeKmsClient();
        directKms.encrypt = async () => blank;
        const direct = publishContext('cipher-blank-ciphertext', 'secret');
        await assert.rejects(
          () => newFilter(directKms).onPublish!(direct),
          (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
        );
        assert.strictEqual(direct.content, 'secret');
      }
    });

    it('ENC-06: classifies null and undefined GenerateDataKey results as non-retryable', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);

      for (const malformed of [null, undefined]) {
        kms.generateDataKey = async () => malformed as any;
        const envelope = publishContext('cipher-kms-aes-128-malformed-edk', 'secret');
        await assert.rejects(
          () => filter.onPublish!(envelope),
          (error: unknown) => {
            assert(error instanceof ConfigEncryptionError);
            assert.strictEqual(error.retryable, false);
            assert(!(error instanceof TypeError));
            return true;
          },
        );
        assert.strictEqual(envelope.content, 'secret');
        assert.strictEqual('encryptedDataKey' in envelope, false);
      }
    });

    it('ENC-06: protects the configured key best-effort on publish and never fails the publish', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms, { kmsKeyId: 'alias/my-key' });

      await encryptContent(filter, 'cipher-myapp', 'v1');
      await encryptContent(filter, 'cipher-kms-aes-128-publish', 'v2');
      await flush();

      assert.deepStrictEqual(kms.setDeletionProtectionCalls, ['alias/my-key']);
      assert.strictEqual(kms.describeKeyCalls.length, 0);
    });

    it('ENC-06: swallows protection failures and retries protection on a later publish', async () => {
      const kms = new FakeKmsClient();
      let attempts = 0;
      kms.setDeletionProtection = async (keyId: string) => {
        kms.setDeletionProtectionCalls.push(keyId);
        attempts += 1;
        if (attempts === 1) {
          throw new Error('protection denied');
        }
      };
      const filter = newFilter(kms, { kmsKeyId: 'alias/my-key' });

      const first = await encryptContent(filter, 'cipher-myapp', 'v1');
      await flush();
      assert.strictEqual(first.content, 'direct-1');

      await encryptContent(filter, 'cipher-myapp', 'v2');
      await flush();
      assert.deepStrictEqual(kms.setDeletionProtectionCalls, ['alias/my-key', 'alias/my-key']);

      await encryptContent(filter, 'cipher-myapp', 'v3');
      await flush();
      assert.deepStrictEqual(kms.setDeletionProtectionCalls, ['alias/my-key', 'alias/my-key']);
    });
  });

  describe('failover and sources (ENC-08)', () => {
    it('ENC-08: decrypts failover records through KMS and has no plaintext bypass', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const { plaintext, ciphertextBlob } = await kms.generateDataKey('alias/acs/mse', 'AES_128');
      const ciphertext = aesEcbEncrypt('emergency-value', plaintext, 'aes-128-ecb');

      assert.strictEqual(
        await decryptContent(
          filter,
          'cipher-kms-aes-128-failover',
          ciphertext,
          ciphertextBlob,
          'failover',
        ),
        'emergency-value',
      );
      assert.deepStrictEqual(kms.decryptCalls, [ciphertextBlob]);

      await assert.rejects(
        () =>
          decryptContent(
            filter,
            'cipher-kms-aes-128-failover',
            'plain-failover-value',
            undefined,
            'failover',
          ),
        CipherDataKeyMissingError,
      );
      await assert.rejects(
        () =>
          decryptContent(
            filter,
            'cipher-other-failover',
            'plain-failover-value',
            undefined,
            'failover',
          ),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === true,
      );
      assert.strictEqual(kms.decryptCalls.length, 2);
    });
  });

  describe('client resolution and lifecycle', () => {
    it('prefers an injected kmsClient over kmsClientFactory', async () => {
      const injected = new FakeKmsClient();
      const fromFactory = new FakeKmsClient();
      let factoryCalls = 0;
      const filter = new ConfigEncryptionFilter({
        kmsClient: injected,
        kmsClientFactory: () => {
          factoryCalls += 1;
          return fromFactory;
        },
      });

      await encryptContent(filter, 'cipher-myapp', 'v1');

      assert.strictEqual(factoryCalls, 0);
      assert.strictEqual(injected.encryptCalls.length, 1);
    });

    it('uses a memoized factory client and passes the effective options', async () => {
      const kms = new FakeKmsClient();
      let received: ConfigEncryptionFilterOptions | undefined;
      const factory: KmsClientFactory = (options) => {
        received = options;
        return kms;
      };
      const options: ConfigEncryptionFilterOptions = {
        serverAddr: '127.0.0.1:8848',
        kmsClientFactory: factory,
        kmsClientKeyContent: 'client-key-json',
        kmsClientKeyFilePath: '/etc/nacos/clientKey.json',
        kmsPassword: 'client-key-password',
        kmsCaFileContent: 'ca-pem',
        kmsCaFilePath: '/etc/nacos/ca.pem',
        kmsEndpoint: 'instance-id.cryptoservice.kms.aliyuncs.com',
      };
      const filter = new ConfigEncryptionFilter(options);

      await encryptContent(filter, 'cipher-myapp', 'v1');
      await encryptContent(filter, 'cipher-myapp', 'v2');

      assert.strictEqual(received, options);
      assert.strictEqual(received?.kmsPassword, 'client-key-password');
      assert.strictEqual(kms.encryptCalls.length, 2);
    });

    it('ENC-05: rejects and remembers an invalid kmsClientFactory result as non-retryable', async () => {
      for (const invalidClient of [null, { encrypt: async () => 'blob' }]) {
        let factoryCalls = 0;
        const filter = new ConfigEncryptionFilter({
          kmsClientFactory: () => {
            factoryCalls += 1;
            return invalidClient as unknown as IKmsClient;
          },
        });

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await assert.rejects(
            () => encryptContent(filter, 'cipher-myapp', 'secret'),
            (error: unknown) =>
              error instanceof ConfigEncryptionError &&
              error.retryable === false &&
              /kmsClientFactory/.test(error.message),
          );
        }
        assert.strictEqual(factoryCalls, 1);
      }
    });

    it('closes an injected client once, tolerates no close, and fails operations after close', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      filter.close();
      filter.close();
      assert.strictEqual(kms.closeCalls, 1);

      await assert.rejects(
        () => encryptContent(filter, 'cipher-myapp', 'v1'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /closed/.test(error.message),
      );
      await assert.rejects(
        () => decryptContent(filter, 'cipher-myapp', 'blob'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /closed/.test(error.message),
      );

      const noClose: IKmsClient = {
        encrypt: async () => 'blob',
        generateDataKey: async () => ({ plaintext: '', ciphertextBlob: '' }),
        decrypt: async () => 'text',
      };
      assert.doesNotThrow(() => newFilter(noClose).close());
    });

    it('does not rebuild a KMS client for operations after close', async () => {
      let factoryCalls = 0;
      const filter = new ConfigEncryptionFilter({
        kmsClientFactory: () => {
          factoryCalls += 1;
          return new FakeKmsClient();
        },
      });
      filter.close();

      await assert.rejects(
        () => encryptContent(filter, 'cipher-myapp', 'v1'),
        ConfigEncryptionError,
      );
      assert.strictEqual(factoryCalls, 0);
    });

    it('does not start a KMS call when the filter context signal is already aborted', async () => {
      const kms = new FakeKmsClient();
      const filter = newFilter(kms);
      const controller = new AbortController();
      controller.abort();
      const ctx: ConfigFilterContext = {
        ...responseContext('cipher-myapp', 'blob'),
        signal: controller.signal,
      };

      await assert.rejects(
        () => filter.onResponse!(ctx),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /aborted/.test(error.message),
      );
      assert.strictEqual(kms.decryptCalls.length, 0);
    });

    it('passes the filter context signal to IKmsClient calls', async () => {
      let receivedSignal: AbortSignal | undefined;
      const kms: IKmsClient = {
        encrypt: async () => 'blob',
        generateDataKey: async () => ({
          plaintext: Buffer.alloc(16, 1).toString('base64'),
          ciphertextBlob: 'edk-1',
        }),
        decrypt: async (_ciphertextBlob: string, options?: { signal?: AbortSignal }) => {
          receivedSignal = options?.signal;
          return 'plain';
        },
      };
      const filter = newFilter(kms);
      const ctx = responseContext('cipher-myapp', 'blob');

      await filter.onResponse!(ctx);

      assert.strictEqual(ctx.content, 'plain');
      assert.strictEqual(receivedSignal, ctx.signal);
    });

    it('does not protect or rebuild a KMS client when close happens during publish', async () => {
      let factoryCalls = 0;
      let protectionCalls = 0;
      let enteredGenerate!: () => void;
      const generateStarted = new Promise<void>((resolve) => {
        enteredGenerate = resolve;
      });
      let releaseGenerate!: () => void;
      const generateGate = new Promise<void>((resolve) => {
        releaseGenerate = resolve;
      });
      const kms = new FakeKmsClient();
      kms.generateDataKey = async () => {
        enteredGenerate();
        await generateGate;
        return {
          plaintext: Buffer.alloc(16, 1).toString('base64'),
          ciphertextBlob: 'edk-gated',
        };
      };
      kms.setDeletionProtection = async () => {
        protectionCalls += 1;
      };
      const filter = new ConfigEncryptionFilter({
        kmsClientFactory: () => {
          factoryCalls += 1;
          return kms;
        },
      });

      const publish = encryptContent(filter, 'cipher-kms-aes-128-app', 'v1');
      await generateStarted;
      filter.close();
      releaseGenerate();
      await publish;
      await flush();

      assert.strictEqual(factoryCalls, 1);
      assert.strictEqual(kms.closeCalls, 1);
      assert.strictEqual(protectionCalls, 0);
    });
  });

  describe('AliyunKmsClient', () => {
    interface FakeKmsModule {
      ctorConfigs: any[];
      apiClient: any;
    }

    function installFakeKmsSdk(apiClient: any): FakeKmsModule {
      const ctorConfigs: any[] = [];
      const Module = require('module');
      const originalLoad = Module._load;
      const FakeClient = function (config: any): any {
        ctorConfigs.push(config);
        return apiClient;
      };
      class Request {
        constructor(params: Record<string, unknown>) {
          Object.assign(this, params);
        }
      }
      const fakeModule: any = FakeClient;
      fakeModule.default = FakeClient;
      fakeModule.EncryptRequest = class extends Request {};
      fakeModule.GenerateDataKeyRequest = class extends Request {};
      fakeModule.DecryptRequest = class extends Request {};
      fakeModule.DescribeKeyRequest = class extends Request {};
      fakeModule.SetDeletionProtectionRequest = class extends Request {};
      mm(Module, '_load', function (request: string, ...args: unknown[]) {
        if (request === '@alicloud/kms20160120') {
          return fakeModule;
        }
        return originalLoad.call(Module, request, ...args);
      });
      return { ctorConfigs, apiClient };
    }

    const baseOptions: ConfigEncryptionFilterOptions = {
      accessKey: 'ak-test',
      secretKey: 'sk-test',
      kmsRegionId: 'cn-hangzhou',
    };

    function providerError(code: string, statusCode: number): Error {
      return Object.assign(new Error(`code: ${statusCode}, ${code} request id: req-test`), {
        code,
        statusCode,
        data: {
          Code: code,
          Message: code,
          RequestId: 'req-test',
          statusCode,
        },
      });
    }

    it('PKG-08: requires the optional KMS SDK lazily and reports a missing package as non-retryable', async () => {
      const Module = require('module');
      const originalLoad = Module._load;
      let loads = 0;
      mm(Module, '_load', function (request: string, ...args: unknown[]) {
        if (request === '@alicloud/kms20160120') {
          loads += 1;
          const error: NodeJS.ErrnoException = new Error(
            "Cannot find module '@alicloud/kms20160120'",
          );
          error.code = 'MODULE_NOT_FOUND';
          throw error;
        }
        return originalLoad.call(Module, request, ...args);
      });
      const kms = new AliyunKmsClient(baseOptions);
      assert.strictEqual(loads, 0);

      await assert.rejects(
        () => kms.decrypt('edk-x'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /@alicloud\/kms20160120/.test(error.message),
      );
      assert.strictEqual(loads, 1);
    });

    it('ENC-05, ENC-06: rejects Java-blank KMS SDK Encrypt and GenerateDataKey outputs once without retry', async () => {
      let encryptCalls = 0;
      let generateCalls = 0;
      installFakeKmsSdk({
        encrypt: async () => {
          encryptCalls += 1;
          return { body: { ciphertextBlob: ' \t\u3000' } };
        },
        generateDataKey: async () => {
          generateCalls += 1;
          return {
            body: {
              plaintext: Buffer.alloc(16, 1).toString('base64'),
              ciphertextBlob: '\n\u3000 ',
            },
          };
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      await assert.rejects(
        () => kms.encrypt('secret'),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
      );
      assert.strictEqual(encryptCalls, 1);

      await assert.rejects(
        () => kms.generateDataKey('alias/custom', 'AES_128'),
        (error: unknown) => error instanceof ConfigEncryptionError && error.retryable === false,
      );
      assert.strictEqual(generateCalls, 1);
    });

    it('rejects missing credentials as a non-retryable configuration failure', async () => {
      const fake = installFakeKmsSdk({});
      const kms = new AliyunKmsClient({});

      await assert.rejects(
        () => kms.decrypt('edk-x'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /credentials/i.test(error.message),
      );
      assert.strictEqual(fake.ctorConfigs.length, 0);
    });

    it('ENC-04: retries a transient KMS failure up to three attempts', async () => {
      let calls = 0;
      const fake = installFakeKmsSdk({
        generateDataKey: async () => {
          calls += 1;
          if (calls < 3) {
            throw new Error('transient KMS outage');
          }
          return {
            body: {
              plaintext: Buffer.alloc(16, 1).toString('base64'),
              ciphertextBlob: 'edk-retry',
            },
          };
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      const result = await kms.generateDataKey('alias/acs/mse', 'AES_128');

      assert.strictEqual(calls, 3);
      assert.strictEqual(result.ciphertextBlob, 'edk-retry');
      assert.strictEqual(fake.ctorConfigs.length, 1);
    });

    it('ENC-04: throws the last provider failure after exhausting attempts', async () => {
      let calls = 0;
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw new Error('persistent KMS outage');
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      await assert.rejects(
        () => kms.decrypt('edk-x'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === true &&
          /persistent KMS outage/.test(error.message),
      );
      assert.strictEqual(calls, 3);
    });

    it('ENC-04: stops retrying a permanent KMS error and preserves the provider cause', async () => {
      let calls = 0;
      const failure = providerError('InvalidCiphertext', 400);
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw failure;
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      await assert.rejects(
        () => kms.decrypt('edk-invalid'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          error.cause === failure,
      );
      assert.strictEqual(calls, 1);
    });

    it('ENC-04: stops retrying when a later Code candidate is a permanent error code', async () => {
      let calls = 0;
      const failure = Object.assign(new Error('provider failure'), {
        code: 400,
        Code: 'InvalidCiphertext',
      });
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw failure;
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      await assert.rejects(
        () => kms.decrypt('edk-invalid'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          error.cause === failure,
      );
      assert.strictEqual(calls, 1);
    });

    it('ENC-04: keeps retrying throttling and service failures with the real SDK error shape', async () => {
      let calls = 0;
      let failure: Error | null = null;
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw failure;
        },
      });

      for (const [code, statusCode] of [
        ['Throttling.User', 400],
        ['InternalFailure', 500],
        ['ServiceUnavailableTemporary', 503],
      ] as const) {
        calls = 0;
        failure = providerError(code, statusCode);
        const kms = new AliyunKmsClient(baseOptions);
        await assert.rejects(
          () => kms.decrypt('edk-transient'),
          (error: unknown) =>
            error instanceof ConfigEncryptionError &&
            error.retryable === true &&
            error.cause === failure,
          code,
        );
        assert.strictEqual(calls, 3, code);
      }
    });

    it('ENC-05: stops retrying SDK parameter-missing and signature failures', async () => {
      let calls = 0;
      let failure: Error | null = null;
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw failure;
        },
      });

      for (const code of [
        'ParameterMissing',
        'MissingParameter',
        'SignatureNonceUsed',
        'SignatureDoesNotMatch',
      ] as const) {
        calls = 0;
        failure = providerError(code, 400);
        const kms = new AliyunKmsClient(baseOptions);
        await assert.rejects(
          () => kms.decrypt('edk-permanent'),
          (error: unknown) =>
            error instanceof ConfigEncryptionError &&
            error.retryable === false &&
            error.cause === failure,
          code,
        );
        assert.strictEqual(calls, 1, code);
      }
    });

    it('ENC-04: stops retrying when the call signal aborts', async () => {
      let calls = 0;
      const controller = new AbortController();
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          controller.abort();
          throw providerError('ServiceUnavailableTemporary', 503);
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      await assert.rejects(
        () => kms.decrypt('edk-aborted', { signal: controller.signal }),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /aborted/.test(error.message),
      );
      assert.strictEqual(calls, 1);
    });

    it('ENC-04: abort during retry backoff clears the delay timer and rejects immediately', async () => {
      let calls = 0;
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw new Error('temporary outage');
        },
      });
      const controller = new AbortController();
      const kms = new AliyunKmsClient(baseOptions);
      await withFakeTimers(async (timers) => {
        const pending = kms.decrypt('edk-backoff', { signal: controller.signal });
        const rejection = assert.rejects(
          pending,
          (error: unknown) =>
            error instanceof ConfigEncryptionError &&
            error.retryable === false &&
            /aborted/.test(error.message),
        );
        await flush();
        assert.strictEqual(calls, 1);
        assert.strictEqual(timers.active().length, 1, 'expected one retry backoff timer');
        controller.abort();
        await flush();
        assert.strictEqual(timers.active().length, 0, 'abort must clear the retry backoff timer');
        await rejection;
      });
    });

    it('ENC-04: close during retry backoff clears the delay timer and rejects immediately', async () => {
      let calls = 0;
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          throw new Error('temporary outage');
        },
      });
      const kms = new AliyunKmsClient(baseOptions);
      await withFakeTimers(async (timers) => {
        const pending = kms.decrypt('edk-backoff-close');
        const rejection = assert.rejects(
          pending,
          (error: unknown) =>
            error instanceof ConfigEncryptionError &&
            error.retryable === false &&
            /closed/.test(error.message),
        );
        await flush();
        assert.strictEqual(calls, 1);
        assert.strictEqual(timers.active().length, 1, 'expected one retry backoff timer');
        kms.close();
        await flush();
        assert.strictEqual(timers.active().length, 0, 'close must clear the retry backoff timer');
        await rejection;
      });
    });

    it('close ends a pending credential wait immediately and clears the attempt timer', async () => {
      const fake = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'late' } }),
      });
      let enteredProvider!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        enteredProvider = resolve;
      });
      let releaseProvider!: (credentials: Record<string, string>) => void;
      const providerGate = new Promise<Record<string, string>>((resolve) => {
        releaseProvider = resolve;
      });
      const kms = new AliyunKmsClient({
        alibabaCloudCredentialsProvider: async () => {
          enteredProvider();
          return providerGate;
        },
      });

      await withFakeTimers(async (timers) => {
        let settled: { error?: unknown } = {};
        const pending = kms.decrypt('edk-wait');
        pending.then(
          () => {
            settled = {};
          },
          (error: unknown) => {
            settled = { error };
          },
        );
        await providerStarted;
        assert.strictEqual(timers.active().length, 1, 'expected the attempt timeout timer');

        kms.close();
        await flush();

        assert.strictEqual(timers.active().length, 0, 'close must clear the pending attempt timer');
        assert(settled.error instanceof ConfigEncryptionError);
        assert.strictEqual(settled.error.retryable, false);
        assert(/closed/.test(settled.error.message));

        releaseProvider({ accessKeyId: 'ak-late', accessKeySecret: 'sk-late' });
        await flush();
        assert.strictEqual(fake.ctorConfigs.length, 0);
      });
    });

    it('stops a pending call after close during async credential resolution without building or calling a client', async () => {
      let encryptCalls = 0;
      let underlyingCloseCalls = 0;
      const fake = installFakeKmsSdk({
        encrypt: async () => {
          encryptCalls += 1;
          return { body: { ciphertextBlob: 'blob' } };
        },
        close: () => {
          underlyingCloseCalls += 1;
        },
      });
      let enteredProvider!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        enteredProvider = resolve;
      });
      let releaseProvider!: (credentials: Record<string, string>) => void;
      const providerGate = new Promise<Record<string, string>>((resolve) => {
        releaseProvider = resolve;
      });
      const kms = new AliyunKmsClient({
        alibabaCloudCredentialsProvider: async () => {
          enteredProvider();
          return providerGate;
        },
      });

      const pending = kms.encrypt('secret');
      await providerStarted;
      kms.close();
      releaseProvider({ accessKeyId: 'ak-late', accessKeySecret: 'sk-late' });

      await assert.rejects(
        () => pending,
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /closed/.test(error.message),
      );
      assert.strictEqual(fake.ctorConfigs.length, 0);
      assert.strictEqual(encryptCalls, 0);
      assert.strictEqual(underlyingCloseCalls, 0);

      await assert.rejects(
        () => kms.decrypt('edk-late'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /closed/.test(error.message),
      );
      assert.strictEqual(fake.ctorConfigs.length, 0);
    });

    it('closing the filter during async credential resolution prevents a post-close client and KMS request', async () => {
      let encryptCalls = 0;
      let underlyingCloseCalls = 0;
      const fake = installFakeKmsSdk({
        encrypt: async () => {
          encryptCalls += 1;
          return { body: { ciphertextBlob: 'blob' } };
        },
        close: () => {
          underlyingCloseCalls += 1;
        },
      });
      let enteredProvider!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        enteredProvider = resolve;
      });
      let releaseProvider!: (credentials: Record<string, string>) => void;
      const providerGate = new Promise<Record<string, string>>((resolve) => {
        releaseProvider = resolve;
      });
      const filter = new ConfigEncryptionFilter({
        alibabaCloudCredentialsProvider: async () => {
          enteredProvider();
          return providerGate;
        },
      });

      const publish = filter.onPublish!(publishContext('cipher-publish', 'secret'));
      await providerStarted;
      filter.close();
      releaseProvider({ accessKeyId: 'ak-late', accessKeySecret: 'sk-late' });

      await assert.rejects(
        () => publish,
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /closed/.test(error.message),
      );
      await flush();
      assert.strictEqual(fake.ctorConfigs.length, 0);
      assert.strictEqual(encryptCalls, 0);
      assert.strictEqual(underlyingCloseCalls, 0);
    });

    it('ENC-04: stops an in-flight call at the overall timeout deadline', async () => {
      let calls = 0;
      installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          await new Promise(() => {});
        },
      });
      const kms = new AliyunKmsClient(baseOptions);
      (kms as any).timeoutMs = 50;

      await assert.rejects(
        () => kms.decrypt('edk-hung'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === true &&
          /timed out/.test(error.message),
      );
      assert.strictEqual(calls, 1);

      const zero = new AliyunKmsClient(baseOptions);
      (zero as any).timeoutMs = 0;
      await assert.rejects(
        () => zero.decrypt('edk'),
        (error: unknown) => error instanceof Error,
      );
    });

    it('ENC-04: does not construct or call a client from a timed-out attempt waiting on credentials', async () => {
      let encryptCalls = 0;
      const fake = installFakeKmsSdk({
        encrypt: async () => {
          encryptCalls += 1;
          return { body: { ciphertextBlob: 'blob' } };
        },
      });
      let enteredProvider!: () => void;
      const providerStarted = new Promise<void>((resolve) => {
        enteredProvider = resolve;
      });
      let releaseProvider!: (credentials: Record<string, string>) => void;
      const providerGate = new Promise<Record<string, string>>((resolve) => {
        releaseProvider = resolve;
      });
      const kms = new AliyunKmsClient({
        alibabaCloudCredentialsProvider: async () => {
          enteredProvider();
          return providerGate;
        },
      });
      (kms as any).timeoutMs = 50;

      const pending = kms.encrypt('secret');
      await providerStarted;
      await assert.rejects(
        () => pending,
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === true &&
          /timed out/.test(error.message),
      );
      releaseProvider({ accessKeyId: 'ak-late', accessKeySecret: 'sk-late' });
      await flush();

      assert.strictEqual(fake.ctorConfigs.length, 0);
      assert.strictEqual(encryptCalls, 0);
    });

    it('reuses one SDK client across concurrent cold-start calls', async () => {
      const fake = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const kms = new AliyunKmsClient(baseOptions);

      const [first, second] = await Promise.all([kms.decrypt('edk-1'), kms.decrypt('edk-2')]);

      assert.strictEqual(first, 'value');
      assert.strictEqual(second, 'value');
      assert.strictEqual(fake.ctorConfigs.length, 1);
      kms.close();
    });

    it('rebuilds the KMS client when resolved credentials change', async () => {
      const fake = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const options: ConfigEncryptionFilterOptions = { ...baseOptions };
      const kms = new AliyunKmsClient(options);

      await kms.decrypt('edk-1');
      await kms.decrypt('edk-2');
      assert.strictEqual(fake.ctorConfigs.length, 1);
      assert.strictEqual(fake.ctorConfigs[0].accessKeyId, 'ak-test');

      options.accessKey = 'ak-rotated';
      options.secretKey = 'sk-rotated';
      await kms.decrypt('edk-3');

      assert.strictEqual(fake.ctorConfigs.length, 2);
      assert.strictEqual(fake.ctorConfigs[1].accessKeyId, 'ak-rotated');
      assert.strictEqual(fake.ctorConfigs[1].accessKeySecret, 'sk-rotated');
    });

    it('closes the replaced SDK client when resolved credentials change', async () => {
      let closeCalls = 0;
      const fake = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
        close: () => {
          closeCalls += 1;
        },
      });
      const options: ConfigEncryptionFilterOptions = { ...baseOptions };
      const kms = new AliyunKmsClient(options);

      await kms.decrypt('edk-1');
      options.accessKey = 'ak-rotated';
      options.secretKey = 'sk-rotated';
      await kms.decrypt('edk-2');

      assert.strictEqual(fake.ctorConfigs.length, 2);
      assert.strictEqual(closeCalls, 1);
      kms.close();
      assert.strictEqual(closeCalls, 2);
    });

    it('configures per-request timeouts and forwards endpoint, region, and CA settings', async () => {
      const fake = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const caContent = '-----BEGIN CERTIFICATE-----\nINLINE\n-----END CERTIFICATE-----\n';
      const kms = new AliyunKmsClient({
        ...baseOptions,
        kmsEndpoint: 'instance.cryptoservice.kms.aliyuncs.com',
        kmsRegionId: 'cn-beijing',
        kmsCaFileContent: caContent,
        kmsCaFilePath: '/path/that/must/not/be/read.pem',
      });

      await kms.decrypt('edk-x');

      const config = fake.ctorConfigs[0];
      assert.strictEqual(config.endpoint, 'instance.cryptoservice.kms.aliyuncs.com');
      assert.strictEqual(config.regionId, 'cn-beijing');
      assert.strictEqual(config.ca, caContent);
      assert.strictEqual(config.type, 'access_key');
      assert(typeof config.readTimeout === 'number' && config.readTimeout > 0);
      assert(typeof config.connectTimeout === 'number' && config.connectTimeout > 0);
    });

    it('rejects missing KMS region and endpoint once as non-retryable after credential resolution', async () => {
      let calls = 0;
      const fake = installFakeKmsSdk({
        decrypt: async () => {
          calls += 1;
          return { body: { plaintext: 'value' } };
        },
      });
      const kms = new AliyunKmsClient({ accessKey: 'ak-test', secretKey: 'sk-test' });

      await assert.rejects(
        () => kms.decrypt('edk-x'),
        (error: unknown) =>
          error instanceof ConfigEncryptionError &&
          error.retryable === false &&
          /kmsRegionId/.test(error.message) &&
          /kmsEndpoint/.test(error.message),
      );
      assert.strictEqual(fake.ctorConfigs.length, 0);
      assert.strictEqual(calls, 0);
    });

    it('accepts region-only, endpoint-only, and resolved signature-region KMS configuration', async () => {
      const fakeRegion = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const regionOnly = new AliyunKmsClient({
        accessKey: 'ak-test',
        secretKey: 'sk-test',
        kmsRegionId: ' cn-hangzhou ',
      });
      assert.strictEqual(await regionOnly.decrypt('edk-x'), 'value');
      assert.strictEqual(fakeRegion.ctorConfigs[0].regionId, 'cn-hangzhou');
      assert.strictEqual('endpoint' in fakeRegion.ctorConfigs[0], false);
      mm.restore();

      const fakeEndpoint = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const endpointOnly = new AliyunKmsClient({
        accessKey: 'ak-test',
        secretKey: 'sk-test',
        kmsEndpoint: ' kms.cn-shanghai.aliyuncs.com ',
      });
      assert.strictEqual(await endpointOnly.decrypt('edk-x'), 'value');
      assert.strictEqual(fakeEndpoint.ctorConfigs[0].endpoint, 'kms.cn-shanghai.aliyuncs.com');
      assert.strictEqual('regionId' in fakeEndpoint.ctorConfigs[0], false);
      mm.restore();

      const fakeFallback = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const signatureFallback = new AliyunKmsClient({
        accessKey: 'ak-test',
        secretKey: 'sk-test',
        signatureRegionId: 'cn-shenzhen',
      });
      assert.strictEqual(await signatureFallback.decrypt('edk-x'), 'value');
      assert.strictEqual(fakeFallback.ctorConfigs[0].regionId, 'cn-shenzhen');
      mm.restore();

      const fakeProvider = installFakeKmsSdk({
        decrypt: async () => ({ body: { plaintext: 'value' } }),
      });
      const providerFallback = new AliyunKmsClient({
        aliyunCredentialsProvider: async () => ({
          accessKeyId: 'ak-provider',
          accessKeySecret: 'sk-provider',
          signatureRegionId: 'cn-chengdu',
        }),
      });
      assert.strictEqual(await providerFallback.decrypt('edk-x'), 'value');
      assert.strictEqual(fakeProvider.ctorConfigs[0].accessKeyId, 'ak-provider');
      assert.strictEqual(fakeProvider.ctorConfigs[0].regionId, 'cn-chengdu');
    });

    it('ignores blank or non-string provider signatureRegionId values and uses the fallback', async () => {
      for (const providerRegion of ['   ', 42]) {
        const fake = installFakeKmsSdk({
          decrypt: async () => ({ body: { plaintext: 'value' } }),
        });
        const kms = new AliyunKmsClient({
          aliyunCredentialsProvider: async () => ({
            accessKeyId: 'ak-provider',
            accessKeySecret: 'sk-provider',
            signatureRegionId: providerRegion as any,
          }),
          signatureRegionId: ' cn-shenzhen ',
        });

        assert.strictEqual(await kms.decrypt('edk-x'), 'value');
        assert.strictEqual(fake.ctorConfigs[0].regionId, 'cn-shenzhen');
        mm.restore();
      }
    });

    it('keeps plain configs and injected KMS clients/factories independent of KMS region and endpoint', async () => {
      const builtInPlain = new ConfigEncryptionFilter({
        accessKey: 'ak-test',
        secretKey: 'sk-test',
      });
      const published = publishContext('plain-data', 'plain-value');
      const responded = responseContext('plain-data', 'plain-value');
      await builtInPlain.onPublish!(published);
      await builtInPlain.onResponse!(responded);
      assert.strictEqual(published.content, 'plain-value');
      assert.strictEqual(responded.content, 'plain-value');

      const injectedKms = new FakeKmsClient();
      const injected = new ConfigEncryptionFilter({ kmsClient: injectedKms });
      const { plaintext, ciphertextBlob } = await injectedKms.generateDataKey(
        'alias/acs/mse',
        'AES_128',
      );
      const ciphertext = aesEcbEncrypt('injected-value', plaintext, 'aes-128-ecb');
      assert.strictEqual(
        await decryptContent(injected, 'cipher-kms-aes-128-injected', ciphertext, ciphertextBlob),
        'injected-value',
      );

      let factoryCalls = 0;
      const factoryKms = new FakeKmsClient();
      const fromFactory = new ConfigEncryptionFilter({
        kmsClientFactory: () => {
          factoryCalls += 1;
          return factoryKms;
        },
      });
      const encrypted = await encryptContent(fromFactory, 'cipher-factory', 'factory-value');
      assert.strictEqual(encrypted.content, 'direct-1');
      assert.strictEqual(
        await decryptContent(fromFactory, 'cipher-factory', encrypted.content),
        'factory-value',
      );
      assert.strictEqual(factoryCalls, 1);
    });

    it('reads kmsCaFilePath when inline CA content is absent and names the option on failure', async () => {
      const os = require('os');
      const fs = require('fs');
      const path = require('path');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-kms-ca-'));
      const caPath = path.join(dir, 'ca.pem');
      const caContent = '-----BEGIN CERTIFICATE-----\nFROM_FILE\n-----END CERTIFICATE-----\n';
      fs.writeFileSync(caPath, caContent, 'utf8');
      try {
        const fake = installFakeKmsSdk({
          decrypt: async () => ({ body: { plaintext: 'value' } }),
        });
        const kms = new AliyunKmsClient({ ...baseOptions, kmsCaFilePath: caPath });
        await kms.decrypt('edk-x');
        assert.strictEqual(fake.ctorConfigs[0].ca, caContent);

        mm.restore();
        installFakeKmsSdk({});
        const missing = new AliyunKmsClient({
          ...baseOptions,
          kmsCaFilePath: path.join(dir, 'missing.pem'),
        });
        await assert.rejects(
          () => missing.decrypt('edk-x'),
          (error: unknown) =>
            error instanceof ConfigEncryptionError &&
            error.retryable === false &&
            /kmsCaFilePath/.test(error.message),
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('calls describeKey and setDeletionProtection with the resolved key ARN', async () => {
      let describeRequest: any;
      let protectRequest: any;
      installFakeKmsSdk({
        describeKey: async (request: any) => {
          describeRequest = request;
          return { body: { keyMetadata: { arn: 'acs:kms:::key/abc', keyId: 'abc' } } };
        },
        setDeletionProtection: async (request: any) => {
          protectRequest = request;
          return { body: {} };
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      const metadata = await kms.describeKey('abc');
      assert.strictEqual(describeRequest.keyId, 'abc');
      assert.strictEqual(metadata.keyMetadata?.arn, 'acs:kms:::key/abc');

      await kms.setDeletionProtection('abc');
      assert.strictEqual(protectRequest.protectedResourceArn, 'acs:kms:::key/abc');
      assert.strictEqual(protectRequest.enableDeletionProtection, true);
    });

    it('ENC-06: rejects deletion protection when DescribeKey returns no usable ARN', async () => {
      for (const metadata of [{}, { arn: '   ' }]) {
        installFakeKmsSdk({
          describeKey: async () => ({ body: { keyMetadata: metadata } }),
        });
        const kms = new AliyunKmsClient(baseOptions);
        await assert.rejects(
          () => kms.setDeletionProtection('abc'),
          (error: unknown) =>
            error instanceof ConfigEncryptionError &&
            error.retryable === false &&
            /ARN/i.test(error.message),
        );
        mm.restore();
      }
    });

    it('ENC-06: retries deletion protection after DescribeKey returns a missing or blank ARN', async () => {
      for (const missingMetadata of [{}, { arn: '   ' }]) {
        let describeCalls = 0;
        let protectCalls = 0;
        installFakeKmsSdk({
          encrypt: async () => ({ body: { ciphertextBlob: 'direct-blob' } }),
          describeKey: async () => {
            describeCalls += 1;
            return {
              body: {
                keyMetadata:
                  describeCalls === 1 ? missingMetadata : { arn: 'acs:kms:::key/default' },
              },
            };
          },
          setDeletionProtection: async () => {
            protectCalls += 1;
            return { body: {} };
          },
        });
        const filter = new ConfigEncryptionFilter(baseOptions);

        await encryptContent(filter, 'cipher-direct', 'v1');
        await flush();
        assert.strictEqual(describeCalls, 1);
        assert.strictEqual(protectCalls, 0);

        await encryptContent(filter, 'cipher-direct', 'v2');
        await flush();
        assert.strictEqual(describeCalls, 2);
        assert.strictEqual(protectCalls, 1);
        filter.close();
        mm.restore();
      }
    });

    it('ENC-06: protects the default key alias when the built-in client is used', async () => {
      let describeRequest: any;
      let protectRequest: any;
      installFakeKmsSdk({
        encrypt: async () => ({ body: { ciphertextBlob: 'direct-blob' } }),
        describeKey: async (request: any) => {
          describeRequest = request;
          return { body: { keyMetadata: { arn: 'acs:kms:::key/default', keyId: 'default' } } };
        },
        setDeletionProtection: async (request: any) => {
          protectRequest = request;
          return { body: {} };
        },
      });
      const filter = new ConfigEncryptionFilter(baseOptions);

      const published = await encryptContent(filter, 'cipher-direct', 'secret');
      await flush();
      filter.close();

      assert.strictEqual(published.content, 'direct-blob');
      assert.strictEqual(describeRequest.keyId, 'alias/acs/mse');
      assert.strictEqual(protectRequest.protectedResourceArn, 'acs:kms:::key/default');
      assert.strictEqual(protectRequest.enableDeletionProtection, true);
    });

    it('ENC-01, ENC-02: encrypts, decrypts, and generates data keys through the SDK request models', async () => {
      const requests: Record<string, any> = {};
      installFakeKmsSdk({
        encrypt: async (request: any) => {
          requests.encrypt = request;
          return { body: { ciphertextBlob: 'direct-blob' } };
        },
        decrypt: async (request: any) => {
          requests.decrypt = request;
          return { body: { plaintext: 'plain' } };
        },
        generateDataKey: async (request: any) => {
          requests.generateDataKey = request;
          return {
            body: {
              plaintext: Buffer.alloc(16, 1).toString('base64'),
              ciphertextBlob: 'edk-blob',
            },
          };
        },
      });
      const kms = new AliyunKmsClient(baseOptions);

      assert.strictEqual(await kms.encrypt('raw-text'), 'direct-blob');
      assert.strictEqual(requests.encrypt.plaintext, 'raw-text');
      assert.strictEqual(requests.encrypt.keyId, 'alias/acs/mse');
      assert.strictEqual(await kms.decrypt('direct-blob'), 'plain');
      assert.strictEqual(requests.decrypt.ciphertextBlob, 'direct-blob');
      const dataKey = await kms.generateDataKey('alias/custom', 'AES_256');
      assert.strictEqual(requests.generateDataKey.keySpec, 'AES_256');
      assert.strictEqual(dataKey.ciphertextBlob, 'edk-blob');
    });
  });
});
