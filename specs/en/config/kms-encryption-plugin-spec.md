<!--
  Copyright 1999-2026 Alibaba Group Holding Ltd.

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
-->

# Nacos Node.js SDK KMS Encryption Plugin Spec

This document holds the rules that belong to the Aliyun KMS encryption plugin. It is a
`ConfigFilter`, as defined by the
[Config Pipeline Spec](./config-pipeline-spec.md#11-encryption), and the pipeline knows
nothing about it.

**Status: draft.** The decisions in #173 settle the failover and KMS-failure policies that
were open when this spec was first written.

The reference implementation is the Java
[nacos-client-mse-extension](https://github.com/nacos-group/nacos-client-mse-extension/tree/61f78cb165607ae3cbc955f1d39137c32806ac72),
mainly `AliyunConfigFilter` and `KmsEncryptor`.

## 1. Which Records It Handles

The plugin handles a record only if its `dataId` starts with `cipher-`. Any other record
passes through unchanged. Blank content also passes through unchanged, on publish and on
response, as in `AliyunConfigFilter`. This applies to every source: server, snapshot, and
failover.

## 2. Formats

| `dataId` prefix | Mode | Data key |
| --- | --- | --- |
| `cipher-kms-aes-128-` | Envelope: KMS `GenerateDataKey` with `AES_128`, then AES on the content | `encryptedDataKey` is required |
| `cipher-kms-aes-256-` | Envelope, with `AES_256` | `encryptedDataKey` is required |
| Any other `cipher-` | Direct: KMS encrypts the content itself | None |

So a missing `encryptedDataKey` is a fault only in envelope mode. In direct mode it is
expected.

On publish, the plugin encrypts the content, and in envelope mode sets `encryptedDataKey`.
The pipeline sends both unchanged.

In envelope mode:

- `GenerateDataKey` returns a Base64 plaintext data key and its KMS-encrypted form. The
  plaintext data key is decoded from Base64 and used as the AES key.
- The content is encrypted with AES/ECB/PKCS5Padding over UTF-8 bytes and encoded as
  Base64. Node.js PKCS#7 padding is identical for the 16-byte AES block size.
- `encryptedDataKey` is the `ciphertextBlob` returned by `GenerateDataKey`.

In direct mode, the raw content string is passed to KMS `Encrypt` as-is, without a
Base64 wrapper, and KMS `Decrypt` returns the raw content string. The result is opaque
to the plugin.

Encrypted data must stay readable by the Java, Go, and Python SDKs, and the reverse.
Plaintext is passed to KMS as-is, and AES content is UTF-8. The default KMS key id is
`alias/acs/mse`, matching the Java, Go, and Python SDKs.

## 3. Failover

A failover record is decrypted like any other source. Selecting failover does not make
encrypted content plaintext, and the plugin has no plaintext bypass. This replaces the
failover rule from #157, as decided in #173.

The pipeline reads the failover record as a pair, like a snapshot:

- Content: `<cacheDir>/failover/<key>`.
- Matching `encryptedDataKey`: `<cacheDir>/encrypted-data-key/failover/<key>`, holding
  the raw key string. Surrounding whitespace is ignored. This mirrors Java
  `LocalEncryptedDataKeyProcessor`, which stores the failover data key in its own file.

A missing key file is simply a record without `encryptedDataKey`. In envelope mode that
is an error; in direct mode it is expected. A change to either the failover content file
or its data key file is a failover change for subscriptions, so adding or fixing the key
starts a fresh decryption attempt without touching the content file. Removing only the
key file is also a change: an envelope record then fails with a missing key.

## 4. KMS Failure Policy

There is no local data-key cache and no plaintext-content fallback. Every envelope
decryption calls KMS `Decrypt` for the record's `encryptedDataKey`. A previously used
data key must not let the same ciphertext, or new ciphertext with the same
`encryptedDataKey`, skip KMS and report success. Direct decrypts always call KMS as well.
A successful earlier read never permits a later KMS failure to deliver the current
version.

When decryption fails:

- `getConfig` rejects with the filter error. It does not try the next source.
- Listener delivery reports the error through the pipeline and leaves the listener's
  delivered version unchanged. A retryable failure is retried for the current effective
  version with the pipeline's normal backoff. After KMS recovers, pending listeners
  receive that version without another server-side config update.
- A non-retryable failure is not retried until the record version changes, for example a
  newer server value, a changed failover record, or a failover data key file change.
- A newer record version, removing the last listener, or `close()` invalidates stale
  delivery attempts. Late results from an invalidated attempt are not delivered.
- Previously delivered application values remain in use; the SDK does not revoke them.
  Non-encrypted config and deletion or empty-content semantics are unchanged.

On publish, a KMS failure propagates from `onPublish`, so `publishSingle` and
`publishConfigCas` reject. Publish does not retry a filter failure.

Closing the filter releases the KMS client when it supports `close()`. A filter operation
after close fails without rebuilding a KMS client. Deletion protection for the configured
key is best-effort on publish and never fails the publish.

## 5. Failure Classification

Every decryption failure is a `ConfigEncryptionError` with a `retryable` boolean, or an
error that carries the same `retryable` property. The pipeline uses
`isNonRetryableFilterError` and does not interpret provider errors.
`ConfigEncryptionError.code` is `NacosErrorCode.ENCRYPTION_ERROR`
(`NACOS_ENCRYPTION_ERROR`).

| Failure | `retryable` |
| --- | --- |
| Envelope record without `encryptedDataKey` | `false` |
| Malformed `encryptedDataKey` or ciphertext | `false` |
| Missing credentials or KMS client configuration | `false` |
| KMS unavailable, throttled, or timed out | `true` |

A failure reported by a KMS client without a `retryable` property is treated as a KMS
operation failure, so it is retryable, except for errors the built-in client classifies
as configuration or malformed-input failures. Provider errors that mark themselves
`retryable: false` keep that classification.

## 6. Public API

The plugin is exported from `@nacos-group/client/config` and the root entry, and through
the bridge packages:

- `ConfigEncryptionFilter`: implements `ConfigFilter` with name `config-encryption` and
  order `0`.
- `AliyunKmsClient`: the default `IKmsClient` backed by the optional
  `@alicloud/kms20160120` package, required lazily only when a KMS call is made. It reuses
  the SDK's Alibaba Cloud credential resolution, rebuilds its client when resolved
  credentials or endpoint settings change, and retries each operation up to three times
  within a 3000 ms overall deadline. Each attempt is bounded by the remaining deadline.
- `ConfigEncryptionError` and `CipherDataKeyMissingError`.
- Types `IKmsClient`, `KmsClientFactory`, `ConfigEncryptionFilterOptions`,
  `KmsDataKey`, `KmsKeyMetadata`, and `KmsKeyDescription`.

`ConfigEncryptionFilter` takes `ConfigEncryptionFilterOptions`, which extends the Config
client options with `kmsClient`, `kmsClientFactory`, `kmsKeyId`, `kmsEndpoint`,
`kmsRegionId`, `kmsCaFileContent`, `kmsCaFilePath`, `kmsClientKeyContent`,
`kmsClientKeyFilePath`, and `kmsPassword`. The client-key options are passed through to a
factory; the built-in client uses RAM credentials and rejects them without a factory.

The KMS client is resolved in this order: an injected `kmsClient`, then
`kmsClientFactory(options)`, then `AliyunKmsClient`. The `IKmsClient` surface is `encrypt`,
`generateDataKey`, `decrypt`, and optional `describeKey`, `setDeletionProtection`, and
`close`.

## 7. HTTP

3.x runs the plugin on gRPC only. See the
[Config Pipeline Spec](./config-pipeline-spec.md#13-transport).
