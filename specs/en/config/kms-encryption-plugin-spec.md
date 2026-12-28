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
response, as in `AliyunConfigFilter`. Blank uses Java `StringUtils.isBlank` semantics
(`Character.isWhitespace` only), so non-breaking spaces and a BOM are content, not blank.
The same blank definition decides whether an envelope `encryptedDataKey` is missing. This
applies to every source: server, snapshot, and failover.

## 2. Formats

| `dataId` prefix | Mode | Data key |
| --- | --- | --- |
| `cipher-kms-aes-128-` | Envelope: KMS `GenerateDataKey` with `AES_128`, then AES on the content | `encryptedDataKey` is required |
| `cipher-kms-aes-256-` | Envelope, with `AES_256` | `encryptedDataKey` is required |
| Any other `cipher-` | Direct: KMS encrypts the content itself | None |

So a missing `encryptedDataKey` is a fault only in envelope mode. In direct mode it is
expected.

On publish, the plugin encrypts the content, and in envelope mode sets `encryptedDataKey`.
The pipeline sends both unchanged. Provider output is validated with the same Java blank
semantics before the publish context is updated: an envelope `GenerateDataKey` result that
is not an object, or whose `ciphertextBlob` is blank, or a direct `Encrypt` result that is
blank, fails as a non-retryable `ConfigEncryptionError`. The built-in `AliyunKmsClient`
applies the same check to its SDK responses. Blank user input still passes through
unchanged, as described in section 1. Publish and CAS therefore fail before any server
write and the previous configuration remains readable.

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
  the raw key string. Surrounding whitespace follows the same Java `StringUtils.isBlank`
  semantics as the rest of the plugin: only `Character.isWhitespace` characters are
  trimmed, so a non-breaking space or BOM remains key content. This mirrors Java
  `LocalEncryptedDataKeyProcessor`, which stores the failover data key in its own file.

A missing key file is simply a record without `encryptedDataKey`. In envelope mode that
is an error; in direct mode it is expected. A change to the actual content or the trimmed
optional data key, including adding, fixing, or removing the key file, is a failover change
for subscriptions, even when both files keep their previous mtimes. Adding or fixing the key
therefore starts a fresh decryption attempt without touching the content file.

The pipeline reads both files twice per attempt, checks an optional generation manifest
before and after, and retries a bounded number of times, as specified in
[Config Pipeline Spec section 5](./config-pipeline-spec.md). A transient non-`ENOENT` read
error is retried and then thrown as `FailoverReadError`; it is never recorded as a missing
key. When content is absent and no manifest exists, the reader returns `null` without
reading a stale key file; while the manifest is present, absent content is rejected or
retried instead of becoming an absent record. A stable pair is required before the filter
sees the record. For strict pairing across
two independent writes, a coordinated writer writes both files in either order and then
atomically replaces `<cacheDir>/failover-generation/<key>` last. That manifest uses marker
`__nacos_failover_generation_v1__: 1` and SHA-256 hashes of the raw content and trimmed key
(`null` when absent or blank). While the manifest is present, partial updates and mismatched
pairs are never delivered; the reader retries until the files and manifest agree. The legacy
two-file layout remains compatible: completed updates during a read are detected by the
double read, but a paused uncoordinated writer cannot be strictly fenced without the
manifest.

A subscription that encounters a failover read error reports it, keeps its last delivered
value, and fences that entry from server/snapshot fallback, queries, listens, and pushes
until a later read resolves or confirms absence. While the read is pending, new deliveries
are suspended, the retry timer is canceled, and in-flight filter attempts are aborted and
invalidated without losing each listener's successful progress; if the same failover
version becomes readable again without a new push, outstanding delivery resumes. Unsubscribing
or closing while pending stops delivery and clears timers. Other entries continue. See
[Config Pipeline Spec section 5](./config-pipeline-spec.md).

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
- A failed application callback is not a decryption failure. Its retry reuses the
  transformed value retained for that listener and `version`, so repeated callback failures
  do not call KMS `Decrypt` again. A different listener that has not received the current
  version, or a changed record version, still decrypts normally.
- Previously delivered application values remain in use; the SDK does not revoke them.
  Non-encrypted config and deletion or empty-content semantics are unchanged.

On publish, a KMS failure propagates from `onPublish`, so `publishSingle` and
`publishConfigCas` reject. Publish does not retry a filter failure.

Closing the filter releases the KMS client when it supports `close()`. A filter operation
after close fails without rebuilding a KMS client. The built-in client records the closed
state: work waiting on credentials or CA loading stops before creating an SDK client or
sending a request, and no retry starts after close.

`context.signal` is passed to KMS calls through the optional call options. The filter and
built-in client check it before starting a call, and the built-in client checks it before
each retry. Each built-in attempt has its own abort signal, which is aborted on timeout or
external abort; an operation waiting on credentials or CA loading therefore stops before
creating an SDK client or sending a request when the attempt ends. An abort also ends the
caller's wait with a non-retryable error, including a wait in retry backoff. Closing the
client also ends a pending attempt or retry backoff wait immediately with a non-retryable
closed error. An already-issued SDK request cannot be physically cancelled; its late result
is ignored and the pipeline discards stale results.

Deletion protection for the effective key id is best-effort on publish and never fails the
publish, including when the default `alias/acs/mse` key id is used without explicit key or
client options. A failed attempt is retried on a later publish; a successful attempt is
remembered for that key id. The built-in client treats a `DescribeKey` response without a
usable non-blank ARN as a failed attempt, so the key id is not remembered and a later
publish retries; a custom client that does not implement the optional method remains a
no-op.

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
| Non-object `GenerateDataKey` result, blank provider EDK (`GenerateDataKey.ciphertextBlob`), or blank direct `Encrypt` result | `false` |
| Invalid `kmsClientFactory` result without callable `encrypt`, `generateDataKey`, and `decrypt` methods | `false` |
| Permanent KMS service error: invalid input, authentication, permission, unsupported operation, or a missing, disabled, or pending key | `false` |
| Missing credentials or KMS client configuration, including neither an endpoint nor an explicit/fallback region for the built-in client | `false` |
| KMS unavailable, throttled, or timed out | `true` |
| KMS internal or service-unavailable failure | `true` |

A failure reported by a KMS client without a boolean `retryable` property is treated as a
retryable KMS operation failure, except for recognized permanent KMS service errors. The
filter and built-in client read `code` or `Code`, including a nested `data` object,
scanning all candidates and using the first non-blank string; blank and non-string
candidates are ignored. An invalid `kmsClientFactory` result is rejected once with a
non-retryable `ConfigEncryptionError` naming `kmsClientFactory`, and the failure is
remembered instead of re-invoking the factory.
Permanent codes include `Invalid*`, `Forbidden*`, `Unauthorized*`, `Unsupported*`,
`Rejected*`, and `Malformed*`, plus `AccessDenied`, `NoPermission`,
`MissingParameter`/`ParameterMissing`, `Signature*`, and key not-found, disabled, or
pending-state errors. Classification is based
on the code, not a blanket 4xx rule: throttling, timeout, `InternalFailure`, and
service-unavailable errors remain retryable. An explicit boolean `retryable` on a provider
error takes precedence. The filter converts provider failures to `ConfigEncryptionError`
before the pipeline sees them; the pipeline uses `isNonRetryableFilterError` and does not
interpret provider errors.

## 6. Public API

The plugin is exported from `@nacos-group/client/config` and the root entry, and through
the bridge packages:

- `ConfigEncryptionFilter`: implements `ConfigFilter` with name `config-encryption` and
  order `0`.
- `AliyunKmsClient`: the default `IKmsClient` backed by the optional
  `@alicloud/kms20160120` package, required lazily only when a KMS call is made. It reuses
  the SDK's Alibaba Cloud credential resolution. After credentials resolve, it requires a
  trimmed `kmsEndpoint` or a trimmed `kmsRegionId`/resolved `signatureRegionId`; if neither
  is available it fails once with a non-retryable `ConfigEncryptionError` before loading or
  constructing the SDK client. Config, environment, and dynamic-provider
  `signatureRegionId` values are normalized as non-blank strings, so blank,
  whitespace-only, or non-string values do not shadow a valid static or environment
  fallback. Region-only and endpoint-only configurations are both valid.
  It reuses one SDK client across concurrent
  calls that resolve the same credentials, rebuilds its client when resolved credentials or
  endpoint settings change, closes the replaced client best-effort, and retries each
  operation up to three times within a 3000 ms overall deadline. Each attempt is bounded by
  the remaining deadline and has its own abort
  signal, so a timed-out or aborted credential/CA wait cannot construct a client or send a
  request after the attempt ends. Plain configs and injected `kmsClient`/`kmsClientFactory`
  clients do not require region or endpoint settings.
- `ConfigEncryptionError` and `CipherDataKeyMissingError`.
- Types `IKmsClient`, `KmsCallOptions`, `KmsClientFactory`, `ConfigEncryptionFilterOptions`,
  `KmsDataKey`, `KmsKeyMetadata`, and `KmsKeyDescription`.

`ConfigEncryptionFilter` takes `ConfigEncryptionFilterOptions`, which extends the Config
client options with `kmsClient`, `kmsClientFactory`, `kmsKeyId`, `kmsEndpoint`,
`kmsRegionId`, `kmsCaFileContent`, `kmsCaFilePath`, `kmsClientKeyContent`,
`kmsClientKeyFilePath`, and `kmsPassword`. The client-key options are passed through to a
factory; the built-in client uses RAM credentials and rejects them without a factory.

The KMS client is resolved in this order: an injected `kmsClient`, then
`kmsClientFactory(options)`, then `AliyunKmsClient`. A factory result is validated once to
be an object with callable `encrypt`, `generateDataKey`, and `decrypt` methods; an invalid
result is rejected non-retryably and remembered so the factory is not called again. The
`IKmsClient` surface is `encrypt`, `generateDataKey`, `decrypt`, and optional
`describeKey`, `setDeletionProtection`, and `close`. The three main calls accept an
optional trailing `{ signal?: AbortSignal }` argument; existing one- and two-argument
implementations remain compatible.

## 7. HTTP

3.x runs the plugin on gRPC only. See the
[Config Pipeline Spec](./config-pipeline-spec.md#13-transport).

## 8. Scope Boundaries

This plugin covers the encryption filter on the 3.x gRPC pipeline. It does not port the
Secret Manager credential source from #157 (`alibabaCloudSecretName` and
`secretManagerClient`); dynamic Aliyun credentials use the shared Config auth options and
credential providers. ClientKey and DKMS callers supply `kmsClient` or `kmsClientFactory`;
the built-in `AliyunKmsClient` authenticates with AK/STS only.

Encrypted CAS forwards ciphertext, `encryptedDataKey`, and `casMd5` unchanged, but
`getConfig()` returns plaintext. A CAS MD5 computed from `getConfig()` is not the
server-side ciphertext MD5. Callers that need CAS on encrypted records must use the raw
record MD5 or a separate metadata token; no plaintext API change is made here.

The cross-language vector test validates the envelope wire format shared with Java, Go, and
Python for the covered AES vectors, including a leading UTF-8 BOM. Other `cipher-*` dataIds
use direct KMS `Encrypt` and `Decrypt` and are not a generic adapter for arbitrary Java
`ConfigFilter` algorithms. Failover uses the content and key sidecar files in §3 and has no
plaintext bypass.
