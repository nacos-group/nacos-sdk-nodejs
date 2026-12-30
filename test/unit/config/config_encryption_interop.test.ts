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
import { ConfigEncryptionFilter } from '../../../packages/client/src/config';
import type {
  ConfigFilterContext,
  IKmsClient,
  KmsDataKey,
} from '../../../packages/client/src/config';

// Fixed AES/ECB/PKCS5Padding vectors produced independently by Java 24.0.1,
// Go 1.24.4, and Python 3.9.6 (cryptography 45.0.5); all three agree.
const VECTORS = {
  aes128: {
    dataId: 'cipher-kms-aes-128-interop',
    encryptedDataKey: 'edk-interop-aes-128',
    keyBase64: 'bmFjb3Mta21zLTEyOC1reQ==',
    plaintext: 'db.password=密码-密钥',
    ciphertext: 'iZ+pUBYGBXC5pCbCZVA/jVjDKt86uKT29NRzNbvUO+Y=',
  },
  aes128Bom: {
    dataId: 'cipher-kms-aes-128-interop-bom',
    encryptedDataKey: 'edk-interop-aes-128',
    keyBase64: 'bmFjb3Mta21zLTEyOC1reQ==',
    plaintext: '\ufeffapp.name=nacos',
    ciphertext: 'HnkguLlBaUZjYu+JlfHvTPMKHgqpBdF3UJI8hizI/PQ=',
  },
  aes256: {
    dataId: 'cipher-kms-aes-256-interop',
    encryptedDataKey: 'edk-interop-aes-256',
    keyBase64: 'bmFjb3Mta21zLTI1Ni1rZXktMDEyMzQ1Njc4OWFiY2Q=',
    plaintext: '多行配置\napp.name=nacos-节点\nemoji=🔐',
    ciphertext: '8kyr2uOlsPeZSoK8x9IFuAl7gWnfBGWbgNfp/xvyAY0FuJkJCve2OAqRupqAEzlT',
  },
};
const ALL_VECTORS = [VECTORS.aes128, VECTORS.aes128Bom, VECTORS.aes256];

class FixedVectorKms implements IKmsClient {
  readonly generateDataKeyCalls: Array<{ keyId: string; keySpec: string }> = [];

  async generateDataKey(keyId: string, keySpec: string): Promise<KmsDataKey> {
    this.generateDataKeyCalls.push({ keyId, keySpec });
    const vector = keySpec === 'AES_256' ? VECTORS.aes256 : VECTORS.aes128;
    return {
      plaintext: vector.keyBase64,
      ciphertextBlob: vector.encryptedDataKey,
    };
  }

  async encrypt(plaintext: string): Promise<string> {
    return plaintext;
  }

  async decrypt(ciphertextBlob: string): Promise<string> {
    if (ciphertextBlob === VECTORS.aes128.encryptedDataKey) {
      return VECTORS.aes128.keyBase64;
    }
    if (ciphertextBlob === VECTORS.aes256.encryptedDataKey) {
      return VECTORS.aes256.keyBase64;
    }
    throw new Error(`unexpected ciphertextBlob ${ciphertextBlob}`);
  }
}

function responseContext(
  dataId: string,
  content: string,
  encryptedDataKey: string,
): ConfigFilterContext {
  return {
    dataId,
    group: 'DEFAULT_GROUP',
    namespace: 'public',
    source: 'server',
    content,
    encryptedDataKey,
    signal: new AbortController().signal,
  };
}

describe('ConfigEncryptionFilter cross-language vectors', () => {
  it('ENC-07: decrypts Java, Go, and Python envelope records', async () => {
    const filter = new ConfigEncryptionFilter({ kmsClient: new FixedVectorKms() });
    for (const vector of ALL_VECTORS) {
      const ctx = responseContext(vector.dataId, vector.ciphertext, vector.encryptedDataKey);
      await filter.onResponse!(ctx);
      assert.strictEqual(ctx.content, vector.plaintext);
    }
    filter.close();
  });

  it('ENC-07: encrypts envelope records that match the shared wire format', async () => {
    const kms = new FixedVectorKms();
    const filter = new ConfigEncryptionFilter({ kmsClient: kms });
    for (const vector of ALL_VECTORS) {
      const ctx: ConfigFilterContext = {
        dataId: vector.dataId,
        group: 'DEFAULT_GROUP',
        namespace: 'public',
        content: vector.plaintext,
        signal: new AbortController().signal,
      };
      await filter.onPublish!(ctx);
      assert.strictEqual(ctx.content, vector.ciphertext);
      assert.strictEqual(ctx.encryptedDataKey, vector.encryptedDataKey);
    }
    assert.deepStrictEqual(kms.generateDataKeyCalls, [
      { keyId: 'alias/acs/mse', keySpec: 'AES_128' },
      { keyId: 'alias/acs/mse', keySpec: 'AES_128' },
      { keyId: 'alias/acs/mse', keySpec: 'AES_256' },
    ]);
    filter.close();
  });
});
