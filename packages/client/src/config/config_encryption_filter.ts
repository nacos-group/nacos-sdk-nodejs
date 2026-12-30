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
import { TextDecoder } from 'util';
import { NacosError, NacosErrorCode } from '../common/errors';
import { resolveAliyunCredentialsAsync } from '../auth/config_auth';
import { Configuration } from './configuration';
import { ClientOptions, IConfiguration } from './interface';
import type { ConfigFilter, ConfigFilterContext } from './config_filter';
import { isJavaBlank } from './java_whitespace';

const fs = require('mz/fs');

const CIPHER_PREFIX = 'cipher-';
const ENVELOPE_AES_128_PREFIX = 'cipher-kms-aes-128-';
const ENVELOPE_AES_256_PREFIX = 'cipher-kms-aes-256-';
const AES_128_KEY_SPEC = 'AES_128';
const AES_256_KEY_SPEC = 'AES_256';
const AES_BLOCK_BYTES = 16;
const DEFAULT_KMS_KEY_ID = 'alias/acs/mse';
const KMS_MAX_ATTEMPTS = 3;
const KMS_RETRY_DELAY_MS = 200;
const KMS_TIMEOUT_MS = 3000;
const NON_RETRYABLE_KMS_CODE_PREFIXES = [
  'invalid',
  'forbidden',
  'unauthorized',
  'unsupported',
  'rejected',
  'malformed',
  'signature',
];
const NON_RETRYABLE_KMS_CODES = new Set([
  'accessdenied',
  'nopermission',
  'missingparameter',
  'parametermissing',
  'signaturedoesnotmatch',
  'signaturenotmatch',
  'keynotfound',
  'aliasnotfound',
  'keydisabled',
  'keypendingdeletion',
  'keypendingimport',
]);

/** Result of a KMS `GenerateDataKey` call. */
export interface KmsDataKey {
  /** Base64-encoded plaintext data key. */
  plaintext: string;
  /** KMS-encrypted data key carried alongside envelope ciphertext. */
  ciphertextBlob: string;
}

/** KMS key metadata returned by `describeKey`. */
export interface KmsKeyMetadata {
  arn?: string;
  keyId?: string;
  [key: string]: unknown;
}

/** Response returned by `describeKey`; providers may nest metadata under `keyMetadata`. */
export interface KmsKeyDescription {
  keyMetadata?: KmsKeyMetadata;
  [key: string]: unknown;
}

/** Optional per-call controls passed to an `IKmsClient`. */
export interface KmsCallOptions {
  signal?: AbortSignal;
}

/**
 * Minimal KMS surface required by `ConfigEncryptionFilter`.
 * Values cross this boundary as raw strings; envelope data keys are Base64-encoded.
 */
export interface IKmsClient {
  encrypt(plaintext: string, keyId?: string, options?: KmsCallOptions): Promise<string>;
  generateDataKey(keyId: string, keySpec: string, options?: KmsCallOptions): Promise<KmsDataKey>;
  decrypt(ciphertextBlob: string, options?: KmsCallOptions): Promise<string>;
  describeKey?(keyId: string): Promise<KmsKeyDescription>;
  setDeletionProtection?(keyId: string, metadata?: KmsKeyDescription): Promise<void>;
  close?(): void | Promise<void>;
}

/** Builds a KMS client from the filter options. */
export type KmsClientFactory = (options: ConfigEncryptionFilterOptions) => IKmsClient;

/** Options for `ConfigEncryptionFilter`: Config client options plus KMS settings. */
export interface ConfigEncryptionFilterOptions extends ClientOptions {
  kmsClient?: IKmsClient;
  kmsClientFactory?: KmsClientFactory;
  kmsKeyId?: string;
  kmsEndpoint?: string;
  kmsRegionId?: string;
  kmsCaFileContent?: string;
  kmsCaFilePath?: string;
  kmsClientKeyContent?: string;
  kmsClientKeyFilePath?: string;
  kmsPassword?: string;
}

/** Configuration failure or KMS operation failure raised while encrypting or decrypting config. */
export class ConfigEncryptionError extends NacosError {
  /** Whether retrying the same operation may succeed later. */
  readonly retryable: boolean;

  constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, { code: NacosErrorCode.ENCRYPTION_ERROR, cause: options.cause });
    this.retryable = options.retryable !== false;
  }
}

/** Envelope ciphertext arrived without the `encryptedDataKey` needed to decrypt it. */
export class CipherDataKeyMissingError extends ConfigEncryptionError {
  constructor(dataId: string) {
    super(`cannot decrypt ${dataId}: encryptedDataKey is missing from the config record`, {
      retryable: false,
    });
  }
}

function matchEnvelopeKeySpec(dataId: string): string | null {
  if (dataId.startsWith(ENVELOPE_AES_128_PREFIX)) {
    return AES_128_KEY_SPEC;
  }
  if (dataId.startsWith(ENVELOPE_AES_256_PREFIX)) {
    return AES_256_KEY_SPEC;
  }
  return null;
}

function expectedKeyBytes(keySpec: string): number {
  return keySpec === AES_256_KEY_SPEC ? 32 : 16;
}

function aesAlgorithmForKeyBytes(keyLength: number): string {
  if (keyLength === 16) return 'aes-128-ecb';
  if (keyLength === 32) return 'aes-256-ecb';
  throw new ConfigEncryptionError(`unsupported AES key length: ${keyLength}`, { retryable: false });
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function trimmedKmsOption(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function decodeStrictBase64(value: string, label: string): Buffer {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !BASE64_PATTERN.test(value)
  ) {
    throw new ConfigEncryptionError(`malformed ${label}: invalid Base64`, { retryable: false });
  }
  return Buffer.from(value, 'base64');
}

function decodeDataKey(plaintext: string, keySpec: string): Buffer {
  const key = decodeStrictBase64(plaintext, 'data key');
  const expected = expectedKeyBytes(keySpec);
  if (key.length !== expected) {
    throw new ConfigEncryptionError(
      `malformed data key: expected ${expected} bytes for ${keySpec}, got ${key.length}`,
      { retryable: false },
    );
  }
  return key;
}

function firstNonBlankString(source: unknown, names: string[]): string | undefined {
  if (!source || typeof source !== 'object') {
    return undefined;
  }
  const record = source as Record<string, unknown>;
  for (const name of names) {
    const value = record[name];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function errorCodeFrom(error: unknown): string | undefined {
  const direct = firstNonBlankString(error, ['code', 'Code']);
  if (direct !== undefined) {
    return direct;
  }
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  return firstNonBlankString((error as { data?: unknown }).data, ['code', 'Code']);
}

function isPermanentKmsErrorCode(code: string): boolean {
  const normalized = code.toLowerCase();
  return (
    NON_RETRYABLE_KMS_CODES.has(normalized) ||
    NON_RETRYABLE_KMS_CODE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

function isProviderRetryable(error: unknown): boolean {
  if (error instanceof ConfigEncryptionError) {
    return error.retryable;
  }
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { retryable?: unknown }).retryable === 'boolean'
  ) {
    return (error as { retryable: boolean }).retryable;
  }
  const code = errorCodeFrom(error);
  if (code && isPermanentKmsErrorCode(code)) {
    return false;
  }
  return true;
}

function closedKmsError(): ConfigEncryptionError {
  return new ConfigEncryptionError('[ConfigEncryptionFilter] KMS client is closed', {
    retryable: false,
  });
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  try {
    return String(error);
  } catch (_) {
    return '[unprintable error]';
  }
}

function toConfigEncryptionError(error: unknown, operation: string): ConfigEncryptionError {
  if (error instanceof ConfigEncryptionError) {
    return error;
  }
  return new ConfigEncryptionError(
    `[ConfigEncryptionFilter] KMS ${operation} failed: ${errorDetail(error)}`,
    {
      retryable: isProviderRetryable(error),
      cause: error,
    },
  );
}

function pickFirstValue(source: unknown, names: string[]): unknown {
  if (!source || typeof source !== 'object') {
    return undefined;
  }
  const record = source as Record<string, unknown>;
  for (const name of names) {
    const value = record[name];
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

/**
 * Default {@link IKmsClient} backed by the optional `@alicloud/kms20160120` package.
 * The package is required lazily on the first KMS operation.
 */
export class AliyunKmsClient implements IKmsClient {
  private readonly options: ConfigEncryptionFilterOptions;
  private readonly configuration: IConfiguration;
  private client: unknown = null;
  private models: Record<string, any> | null = null;
  private clientKey: string | null = null;
  private timeoutMs = KMS_TIMEOUT_MS;
  private caPromise: Promise<string | undefined> | null = null;
  private closed = false;
  private readonly closeController = new AbortController();

  constructor(options: ConfigEncryptionFilterOptions = {}) {
    this.options = options;
    this.configuration = new Configuration(options);
  }

  async encrypt(plaintext: string, keyId?: string, options?: KmsCallOptions): Promise<string> {
    const signal = options?.signal;
    return this.call(
      'Encrypt',
      async (attemptSignal) => {
        const client = await this.ensureClient(attemptSignal);
        this.assertOpen(attemptSignal);
        const models = this.requireModels();
        const request = new models.EncryptRequest({
          keyId: keyId || DEFAULT_KMS_KEY_ID,
          plaintext,
        });
        const response = await client.encrypt(request);
        this.assertOpen(attemptSignal);
        const ciphertextBlob = response?.body?.ciphertextBlob;
        if (typeof ciphertextBlob !== 'string' || isJavaBlank(ciphertextBlob)) {
          throw new ConfigEncryptionError(
            '[ConfigEncryptionFilter] KMS Encrypt returned an empty ciphertext',
            { retryable: false },
          );
        }
        return ciphertextBlob;
      },
      signal,
    );
  }

  async generateDataKey(
    keyId: string,
    keySpec: string,
    options?: KmsCallOptions,
  ): Promise<KmsDataKey> {
    const signal = options?.signal;
    return this.call(
      'GenerateDataKey',
      async (attemptSignal) => {
        const client = await this.ensureClient(attemptSignal);
        this.assertOpen(attemptSignal);
        const models = this.requireModels();
        const request = new models.GenerateDataKeyRequest({ keyId, keySpec });
        const response = await client.generateDataKey(request);
        this.assertOpen(attemptSignal);
        const body = response?.body ?? {};
        if (
          typeof body.plaintext !== 'string' ||
          body.plaintext.length === 0 ||
          typeof body.ciphertextBlob !== 'string' ||
          isJavaBlank(body.ciphertextBlob)
        ) {
          throw new ConfigEncryptionError(
            '[ConfigEncryptionFilter] KMS GenerateDataKey returned an empty data key',
            { retryable: false },
          );
        }
        return { plaintext: body.plaintext, ciphertextBlob: body.ciphertextBlob };
      },
      signal,
    );
  }

  async decrypt(ciphertextBlob: string, options?: KmsCallOptions): Promise<string> {
    const signal = options?.signal;
    return this.call(
      'Decrypt',
      async (attemptSignal) => {
        const client = await this.ensureClient(attemptSignal);
        this.assertOpen(attemptSignal);
        const models = this.requireModels();
        const request = new models.DecryptRequest({ ciphertextBlob });
        const response = await client.decrypt(request);
        this.assertOpen(attemptSignal);
        const plaintext = response?.body?.plaintext;
        if (typeof plaintext !== 'string' || plaintext.length === 0) {
          throw new ConfigEncryptionError(
            '[ConfigEncryptionFilter] KMS Decrypt returned an empty plaintext',
            { retryable: false },
          );
        }
        return plaintext;
      },
      signal,
    );
  }

  async describeKey(keyId: string): Promise<KmsKeyDescription> {
    return this.call('DescribeKey', async (attemptSignal) => {
      const client = await this.ensureClient(attemptSignal);
      this.assertOpen(attemptSignal);
      const models = this.requireModels();
      const request = new models.DescribeKeyRequest({ keyId });
      const response = await client.describeKey(request);
      this.assertOpen(attemptSignal);
      return (response?.body ?? {}) as KmsKeyDescription;
    });
  }

  async setDeletionProtection(keyId: string, metadata?: KmsKeyDescription): Promise<void> {
    const keyMetadata = metadata ?? (await this.describeKey(keyId));
    const nested = pickFirstValue(keyMetadata, ['keyMetadata', 'KeyMetadata']);
    const arn =
      firstNonBlankString(keyMetadata, ['arn', 'Arn']) ??
      firstNonBlankString(nested, ['arn', 'Arn']);
    if (arn === undefined) {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] KMS DescribeKey returned no usable ARN for deletion protection',
        { retryable: false },
      );
    }
    await this.call('SetDeletionProtection', async (attemptSignal) => {
      const client = await this.ensureClient(attemptSignal);
      this.assertOpen(attemptSignal);
      const models = this.requireModels();
      const request = new models.SetDeletionProtectionRequest({
        protectedResourceArn: arn,
        enableDeletionProtection: true,
        deletionProtectionDescription: 'key is used by nacos-sdk-nodejs encrypted config',
      });
      await client.setDeletionProtection(request);
      this.assertOpen(attemptSignal);
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeController.abort();
    this.caPromise = null;
    const client = this.client;
    this.client = null;
    this.models = null;
    this.clientKey = null;
    this.closeUnderlyingClient(client);
  }

  private closeUnderlyingClient(client: unknown): void {
    if (!client || typeof (client as { close?: unknown }).close !== 'function') {
      return;
    }
    try {
      const result = (client as { close: () => unknown }).close();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(() => {
          // Best-effort cleanup.
        });
      }
    } catch (_) {
      // Best-effort cleanup.
    }
  }

  private assertOpen(signal?: AbortSignal): void {
    if (this.closed) {
      throw closedKmsError();
    }
    if (signal?.aborted) {
      throw new ConfigEncryptionError('[ConfigEncryptionFilter] KMS operation was aborted', {
        retryable: false,
      });
    }
  }

  private async call<T>(
    operation: string,
    run: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await this.requestWithRetry(run, signal);
    } catch (err) {
      throw toConfigEncryptionError(err, operation);
    }
  }

  private requireModels(): Record<string, any> {
    if (!this.models) {
      throw new ConfigEncryptionError('[ConfigEncryptionFilter] KMS client is not initialized', {
        retryable: false,
      });
    }
    return this.models;
  }

  private async ensureClient(signal?: AbortSignal): Promise<any> {
    this.assertOpen(signal);
    if (this.client && this.clientKey === null) {
      return this.client;
    }
    if (
      this.options.kmsClientKeyContent ||
      this.options.kmsClientKeyFilePath ||
      this.options.kmsPassword
    ) {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] kmsClientKeyContent / kmsClientKeyFilePath / kmsPassword ' +
          'require a kmsClientFactory: the built-in client authenticates with AK/STS and cannot ' +
          'use a ClientKey.',
        { retryable: false },
      );
    }
    const credentials = await resolveAliyunCredentialsAsync(this.configuration);
    this.assertOpen(signal);
    if (!credentials.accessKeyId || !credentials.accessKeySecret) {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] missing Alibaba Cloud credentials for KMS; configure ' +
          'accessKey/secretKey, environment credentials, or a kmsClientFactory.',
        { retryable: false },
      );
    }
    const endpoint = trimmedKmsOption(this.options.kmsEndpoint);
    const regionId =
      trimmedKmsOption(this.options.kmsRegionId) ?? trimmedKmsOption(credentials.signatureRegionId);
    if (!endpoint && !regionId) {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] missing KMS region and endpoint for the built-in client; ' +
          'configure kmsRegionId (or a resolved signatureRegionId) or kmsEndpoint.',
        { retryable: false },
      );
    }
    let kmsModule: Record<string, any>;
    try {
      kmsModule = require('@alicloud/kms20160120');
    } catch (err) {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] KMS-encrypted config requires the optional dependency ' +
          '"@alicloud/kms20160120". Run `npm install @alicloud/kms20160120` to use cipher- ' +
          'dataIds.',
        { retryable: false, cause: err },
      );
    }
    const ClientCtor = kmsModule.default || kmsModule;
    const credentialsKey = [
      credentials.accessKeyId,
      credentials.accessKeySecret,
      credentials.securityToken || '',
      endpoint || '',
      regionId || '',
    ].join('|');
    if (this.client && this.clientKey === credentialsKey) {
      return this.client;
    }
    const config: Record<string, unknown> = {
      accessKeyId: credentials.accessKeyId,
      accessKeySecret: credentials.accessKeySecret,
      readTimeout: this.timeoutMs,
      connectTimeout: this.timeoutMs,
      type: credentials.securityToken ? 'sts' : 'access_key',
    };
    if (credentials.securityToken) {
      config.securityToken = credentials.securityToken;
    }
    if (endpoint) {
      config.endpoint = endpoint;
    }
    if (regionId) {
      config.regionId = regionId;
    }
    const ca = await this.resolveCa();
    this.assertOpen(signal);
    if (this.client && this.clientKey === credentialsKey) {
      return this.client;
    }
    if (ca) {
      config.ca = ca;
    }
    const nextClient = new (ClientCtor as new (config: Record<string, unknown>) => unknown)(config);
    const previousClient = this.client;
    this.models = kmsModule;
    this.client = nextClient;
    this.clientKey = credentialsKey;
    if (previousClient) {
      this.closeUnderlyingClient(previousClient);
    }
    return nextClient;
  }

  private resolveCa(): Promise<string | undefined> {
    if (!this.caPromise) {
      this.caPromise = this.loadCa().catch((err) => {
        this.caPromise = null;
        throw err;
      });
    }
    return this.caPromise;
  }

  private async loadCa(): Promise<string | undefined> {
    const content = this.options.kmsCaFileContent;
    if (content) {
      return content;
    }
    const filePath = this.options.kmsCaFilePath;
    if (!filePath) {
      return undefined;
    }
    try {
      return (await fs.readFile(filePath, 'utf8')) as string;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ConfigEncryptionError(
        `[ConfigEncryptionFilter] cannot read kmsCaFilePath "${filePath}": ${detail}`,
        { retryable: false, cause: err },
      );
    }
  }

  private async requestWithRetry<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.assertOpen(signal);
    const begin = Date.now();
    const deadline = begin + this.timeoutMs;
    let lastError: unknown;
    let attempts = 0;
    while (attempts < KMS_MAX_ATTEMPTS) {
      this.assertOpen(signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      attempts += 1;
      try {
        return await this.withTimeout(operation, remaining, signal);
      } catch (err) {
        lastError = err;
        if (!isProviderRetryable(err)) {
          throw err;
        }
        this.assertOpen(signal);
        if (attempts < KMS_MAX_ATTEMPTS) {
          const budget = deadline - Date.now();
          if (budget <= 0) {
            break;
          }
          await this.waitRetryDelay(Math.min(KMS_RETRY_DELAY_MS, budget), signal);
          this.assertOpen(signal);
        }
      }
    }
    throw (
      lastError ??
      new ConfigEncryptionError(
        '[ConfigEncryptionFilter] KMS request did not complete within the timeout budget',
        { retryable: true },
      )
    );
  }

  private waitRetryDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
    const stopSignals = [this.closeController.signal];
    if (signal) {
      stopSignals.push(signal);
    }
    if (stopSignals.some((stopSignal) => stopSignal.aborted)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        for (const stopSignal of stopSignals) {
          stopSignal.removeEventListener('abort', done);
        }
        resolve();
      };
      timer = setTimeout(done, delayMs);
      for (const stopSignal of stopSignals) {
        stopSignal.addEventListener('abort', done, { once: true });
      }
    });
  }

  private async withTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const attempt = new AbortController();
    const closeSignal = this.closeController.signal;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let onClose: (() => void) | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          attempt.abort();
          reject(
            new ConfigEncryptionError(
              `[ConfigEncryptionFilter] KMS request timed out after ${timeoutMs} ms`,
              { retryable: true },
            ),
          );
        }, timeoutMs);
        if (signal) {
          onAbort = () => {
            attempt.abort();
            reject(
              new ConfigEncryptionError('[ConfigEncryptionFilter] KMS operation was aborted', {
                retryable: false,
              }),
            );
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }
        onClose = () => {
          attempt.abort();
          reject(closedKmsError());
        };
        if (closeSignal.aborted) {
          onClose();
        } else {
          closeSignal.addEventListener('abort', onClose, { once: true });
        }
      });
      return await Promise.race([operation(attempt.signal), timeout]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      if (onClose) {
        closeSignal.removeEventListener('abort', onClose);
      }
    }
  }
}

/**
 * A `ConfigFilter` that encrypts and decrypts `cipher-` records using Aliyun KMS.
 * Envelope prefixes (`cipher-kms-aes-128-`, `cipher-kms-aes-256-`) use a KMS data key
 * and AES/ECB/PKCS5Padding; other `cipher-` records are encrypted directly by KMS.
 */
export class ConfigEncryptionFilter implements ConfigFilter {
  readonly name = 'config-encryption';
  readonly order = 0;

  private readonly options: ConfigEncryptionFilterOptions;
  private kmsClient: IKmsClient | null;
  private kmsClientError: ConfigEncryptionError | null = null;
  private readonly protectedKeyIds = new Set<string>();
  private closed = false;

  constructor(options: ConfigEncryptionFilterOptions = {}) {
    this.options = options;
    this.kmsClient = options.kmsClient ?? null;
  }

  async onPublish(context: ConfigFilterContext): Promise<void> {
    this.requireOpen(context.signal);
    const { dataId, content } = context;
    if (!dataId.startsWith(CIPHER_PREFIX) || isJavaBlank(content)) {
      return;
    }
    const keySpec = matchEnvelopeKeySpec(dataId);
    if (keySpec) {
      const dataKey = await this.callKms('GenerateDataKey', () =>
        this.getKmsClient().generateDataKey(this.keyId(), keySpec, { signal: context.signal }),
      );
      if (
        !dataKey ||
        typeof dataKey !== 'object' ||
        typeof dataKey.plaintext !== 'string' ||
        typeof dataKey.ciphertextBlob !== 'string' ||
        isJavaBlank(dataKey.ciphertextBlob)
      ) {
        throw new ConfigEncryptionError(
          '[ConfigEncryptionFilter] KMS GenerateDataKey returned an incomplete data key',
          { retryable: false },
        );
      }
      const key = decodeDataKey(dataKey.plaintext, keySpec);
      context.content = aesEcbEncrypt(content, key);
      context.encryptedDataKey = dataKey.ciphertextBlob;
    } else {
      const ciphertext = await this.callKms('Encrypt', () =>
        this.getKmsClient().encrypt(content, this.keyId(), { signal: context.signal }),
      );
      if (typeof ciphertext !== 'string' || isJavaBlank(ciphertext)) {
        throw new ConfigEncryptionError(
          '[ConfigEncryptionFilter] KMS Encrypt returned an empty ciphertext',
          { retryable: false },
        );
      }
      context.content = ciphertext;
    }
    this.scheduleKeyProtection();
  }

  async onResponse(context: ConfigFilterContext): Promise<void> {
    this.requireOpen(context.signal);
    const { dataId, content } = context;
    if (!dataId.startsWith(CIPHER_PREFIX) || isJavaBlank(content)) {
      return;
    }
    const keySpec = matchEnvelopeKeySpec(dataId);
    if (!keySpec) {
      const plaintext = await this.callKms('Decrypt', () =>
        this.getKmsClient().decrypt(content, { signal: context.signal }),
      );
      if (typeof plaintext !== 'string') {
        throw new ConfigEncryptionError(
          '[ConfigEncryptionFilter] KMS Decrypt returned a non-string plaintext',
          { retryable: false },
        );
      }
      context.content = plaintext;
      return;
    }
    const encryptedDataKey = context.encryptedDataKey;
    if (typeof encryptedDataKey !== 'string' || isJavaBlank(encryptedDataKey)) {
      throw new CipherDataKeyMissingError(dataId);
    }
    const ciphertext = decodeStrictBase64(content, 'ciphertext');
    if (ciphertext.length === 0 || ciphertext.length % AES_BLOCK_BYTES !== 0) {
      throw new ConfigEncryptionError(
        'malformed ciphertext: length must be a non-zero multiple of the AES block size',
        { retryable: false },
      );
    }
    const plaintextDataKey = await this.callKms('Decrypt', () =>
      this.getKmsClient().decrypt(encryptedDataKey, { signal: context.signal }),
    );
    if (typeof plaintextDataKey !== 'string') {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] KMS Decrypt returned a non-string data key',
        { retryable: false },
      );
    }
    const key = decodeDataKey(plaintextDataKey, keySpec);
    context.content = aesEcbDecrypt(ciphertext, key);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.protectedKeyIds.clear();
    const client = this.kmsClient;
    if (client && client.close) {
      try {
        const result = client.close();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch(() => {
            // Best-effort cleanup.
          });
        }
      } catch (_) {
        // Best-effort cleanup.
      }
    }
  }

  private requireOpen(signal?: AbortSignal): void {
    if (this.closed) {
      throw new ConfigEncryptionError(
        '[ConfigEncryptionFilter] filter is closed and can no longer reach KMS',
        { retryable: false },
      );
    }
    if (signal?.aborted) {
      throw new ConfigEncryptionError('[ConfigEncryptionFilter] KMS operation was aborted', {
        retryable: false,
      });
    }
  }

  private keyId(): string {
    return this.options.kmsKeyId || DEFAULT_KMS_KEY_ID;
  }

  private getKmsClient(): IKmsClient {
    this.requireOpen();
    if (this.kmsClientError) {
      throw this.kmsClientError;
    }
    if (!this.kmsClient) {
      this.kmsClient = this.createKmsClient();
    }
    return this.kmsClient;
  }

  private createKmsClient(): IKmsClient {
    if (!this.options.kmsClientFactory) {
      return new AliyunKmsClient(this.options);
    }
    const client = this.options.kmsClientFactory(this.options);
    if (
      !client ||
      typeof client !== 'object' ||
      typeof client.encrypt !== 'function' ||
      typeof client.generateDataKey !== 'function' ||
      typeof client.decrypt !== 'function'
    ) {
      this.kmsClientError = new ConfigEncryptionError(
        '[ConfigEncryptionFilter] kmsClientFactory must return a client with encrypt, ' +
          'generateDataKey, and decrypt methods',
        { retryable: false },
      );
      throw this.kmsClientError;
    }
    return client;
  }

  private async callKms<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw toConfigEncryptionError(err, operation);
    }
  }

  private scheduleKeyProtection(): void {
    const keyId = this.keyId();
    if (this.closed || this.protectedKeyIds.has(keyId)) {
      return;
    }
    this.protectedKeyIds.add(keyId);
    Promise.resolve()
      .then(() => this.protectKey(keyId))
      .catch(() => {
        this.protectedKeyIds.delete(keyId);
      });
  }

  private async protectKey(keyId: string): Promise<void> {
    if (this.closed) {
      return;
    }
    const client = this.getKmsClient();
    if (!client.setDeletionProtection) {
      return;
    }
    await client.setDeletionProtection(keyId);
  }
}

function aesEcbEncrypt(plaintext: string, key: Buffer): string {
  const cipher = crypto.createCipheriv(aesAlgorithmForKeyBytes(key.length), key, null);
  return Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]).toString(
    'base64',
  );
}

function aesEcbDecrypt(ciphertext: Buffer, key: Buffer): string {
  let decrypted: Buffer;
  try {
    const decipher = crypto.createDecipheriv(aesAlgorithmForKeyBytes(key.length), key, null);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    throw new ConfigEncryptionError('malformed ciphertext: AES decryption failed', {
      retryable: false,
      cause: err,
    });
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decrypted);
  } catch (err) {
    throw new ConfigEncryptionError('malformed ciphertext: decrypted content is not valid UTF-8', {
      retryable: false,
      cause: err,
    });
  }
}
