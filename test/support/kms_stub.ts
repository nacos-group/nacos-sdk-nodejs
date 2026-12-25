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
import * as crypto from 'crypto';
import type { IKmsClient, KmsDataKey } from '../../packages/client/src/config';

/** Hermetic KMS stand-in for pipeline and public-client encryption tests. */
export class KmsStub implements IKmsClient {
  readonly keys = new Map<string, string>();
  generateDataKeyCalls: Array<{ keyId: string; keySpec: string }> = [];
  encryptCalls: Array<{ plaintext: string; keyId?: string }> = [];
  decryptCalls: string[] = [];
  decryptGate: Promise<void> | null = null;
  setDeletionProtectionCalls: string[] = [];
  closeCalls = 0;
  decryptFailures = 0;
  decryptFailure: unknown = null;
  decryptFailuresByCiphertext = new Map<string, number>();
  decryptFailureByCiphertext = new Map<string, unknown>();
  generateDataKeyFailures = 0;
  generateDataKeyFailure: unknown = null;
  generateDataKeyOverride:
    ((keyId: string, keySpec: string) => KmsDataKey | Promise<KmsDataKey>) | null = null;
  encryptOverride: ((plaintext: string, keyId?: string) => string | Promise<string>) | null = null;

  async generateDataKey(keyId: string, keySpec: string): Promise<KmsDataKey> {
    this.generateDataKeyCalls.push({ keyId, keySpec });
    if (this.generateDataKeyFailures > 0) {
      this.generateDataKeyFailures -= 1;
      throw this.generateDataKeyFailure ?? new Error('KMS unavailable');
    }
    if (this.generateDataKeyOverride) {
      return await this.generateDataKeyOverride(keyId, keySpec);
    }
    const byteLength = keySpec === 'AES_256' ? 32 : 16;
    const plaintext = Buffer.alloc(byteLength, this.generateDataKeyCalls.length).toString('base64');
    const ciphertextBlob = `edk-${keySpec}-${this.generateDataKeyCalls.length}`;
    this.keys.set(ciphertextBlob, plaintext);
    return { plaintext, ciphertextBlob };
  }

  async encrypt(plaintext: string, keyId?: string): Promise<string> {
    this.encryptCalls.push({ plaintext, keyId });
    if (this.encryptOverride) {
      return await this.encryptOverride(plaintext, keyId);
    }
    const ciphertextBlob = `direct-${this.encryptCalls.length}`;
    this.keys.set(ciphertextBlob, plaintext);
    return ciphertextBlob;
  }

  async decrypt(ciphertextBlob: string): Promise<string> {
    this.decryptCalls.push(ciphertextBlob);
    const gate = this.decryptGate;
    if (gate) {
      await gate;
    }
    if (this.decryptFailures > 0) {
      this.decryptFailures -= 1;
      throw this.decryptFailure ?? new Error('KMS unavailable');
    }
    const scopedFailures = this.decryptFailuresByCiphertext.get(ciphertextBlob) ?? 0;
    if (scopedFailures > 0) {
      this.decryptFailuresByCiphertext.set(ciphertextBlob, scopedFailures - 1);
      throw (
        this.decryptFailureByCiphertext.get(ciphertextBlob) ??
        this.decryptFailure ??
        new Error('KMS unavailable')
      );
    }
    const plaintext = this.keys.get(ciphertextBlob);
    if (plaintext === undefined) {
      throw new Error(`KmsStub: unknown ciphertextBlob ${ciphertextBlob}`);
    }
    return plaintext;
  }

  async setDeletionProtection(keyId: string): Promise<void> {
    this.setDeletionProtectionCalls.push(keyId);
  }

  close(): void {
    this.closeCalls += 1;
  }
}

export function aesEcbEncryptBase64(
  plaintext: string,
  base64Key: string,
  algorithm: 'aes-128-ecb' | 'aes-256-ecb',
): string {
  const cipher = crypto.createCipheriv(algorithm, Buffer.from(base64Key, 'base64'), null);
  return Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]).toString(
    'base64',
  );
}
