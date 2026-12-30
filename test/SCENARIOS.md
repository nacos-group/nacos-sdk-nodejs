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

# Node.js SDK Scenario Matrix

This matrix lists the scenarios required for 3.0. The
[Test Design Spec](../specs/en/testing/test-design-spec.md) defines the layers, the gates,
and the status values.

- **Layer:** `U` unit, `W` wire contract, `I` integration, `R` reliability job, `P` package.
- **Gate:** the first release that needs the scenario.
- **Rule:** the spec section the scenario verifies. `Impl` is the Node.js SDK Implementation
  Spec, `Arch` the Architecture Spec, `Runtime` the Node.js Runtime Spec, `Config` the Config
  Pipeline Spec, and `Naming` the Naming Runtime Spec.

`Partial` means that a 2.x test exercises the behavior. See the
[Coverage Registry](./COVERAGE.md#existing-test-files).

The #168 toolchain migration preserves runtime behavior. LC-07 remains `Partial`
because legacy heartbeat timers still remain referenced until their interval
elapses after close; fixing those lifecycle semantics is outside this migration.

## Lifecycle

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| LC-01 | Invalid options | The constructor throws. | U | beta | Impl 3 | Pending |
| LC-02 | Server available | `ready()` resolves for both clients. | I | beta | Impl 3 | Partial |
| LC-03 | Naming, server unreachable | `ready()` rejects. | U | beta | Impl 3.1 | Pending |
| LC-04 | Config, server unreachable | `error` is emitted, `ready()` resolves, and the snapshot is served to `getConfig` and to a new listener. | U | beta | Impl 3.1 | Covered |
| LC-05 | `close()` twice | The second call has no effect. | U | beta | Impl 3 | Pending |
| LC-06 | Calls after `close()` | Requests reject, including `getServerStatus()`, and no listener is called. Persistent registration and deregistration reject before route selection whether the HTTP fallback already exists or was never created; discovery reads reject without returning an empty view; no request, HTTP proxy, record, listener, or redo timer is created after close. Pending unary calls reject on shutdown without consuming a late success. Config Pipeline `getConfig`, `remove`, `publishSingle` and `publishConfigCas` reject with `NacosConnectionError` after close, and pending calls reject on close without proxy, snapshot, filter or listener work. A shutdown signal stops synchronously before cleanup awaits: persistent gRPC retries and pending or next-server HTTP sends (including after credential signing) are blocked once close starts, while requests already handed to the network may complete. Closing the KMS encryption filter during async provider setup builds no KMS client and sends no KMS request. The HTTP endpoint refresh timer is cancelled and the HTTP naming proxy is shut down for both the gRPC HTTP fallback and the direct HTTP transport. | U | beta | Impl 3 | Covered |
| LC-07 | Exit after `close()` | The process exits with no open handles. The default gRPC unary request timeout timer calls `unref()`. | U, P | beta | Runtime 7 | Partial |
| LC-08 | Deprecated option | It works, logs one warning, and the new name wins if both are set. | U | beta | Impl 4 | Pending |
| LC-09 | `namespace` not set | Requests use `public`. Cache paths use `default_tenant`. | U | beta | Impl 4 | Pending |
| LC-10 | Logger omitted | Naming accepts an omitted logger and defaults to `console` on both transports, matching Config; an explicit null logger is still rejected. | U | beta | Impl 4 | Covered |

## Boundary

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| BND-01 | Missing `dataId` or `group` | `NacosValidationError` before any request. | U | beta | Impl 6 | Pending |
| BND-02 | Neither `serverAddr` nor `endpoint` | The constructor throws. | U | beta | Impl 4 | Pending |
| BND-03 | Missing or blank service/group name or instance address | `NacosValidationError` before any request. | U | beta | Impl 6, Naming 1.1 | Covered |
| BND-04 | Persistent instance in a batch call | `NacosValidationError`. | U | rc | Naming 2.2 | Covered |
| BND-05 | Unknown `transport` value | The constructor throws. | U | beta | Impl 3 | Pending |

## Errors

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| ERR-01 | `publishSingle`, non-200 response | Rejects with `NacosServerError`. | U | beta | Impl 5.1 | Covered |
| ERR-02 | `remove`, non-200 response | Rejects with `NacosServerError`. | U | beta | Impl 5.1 | Covered |
| ERR-03 | `publishConfigCas` | Correct MD5 resolves `true` and the server content changes. Stale MD5 resolves `false` and the server content is unchanged. Any other failure rejects. | U, I | beta | Impl 5.1 | Covered |
| ERR-04 | Legacy config APIs on gRPC | Each rejects with `NacosUnsupportedError`. | U | beta | Impl 5.3 | Covered |
| ERR-05 | Failed attempt versus failed call | A failed attempt may be followed by a successful attempt. A finally failed call never becomes success, empty data, or a different error class. A typed business failure is not a protocol `ErrorResponse`. | U | beta | Impl 6 | Covered |
| ERR-06 | Background failure, no `error` listener | The process does not crash. | U | beta | Impl 6 | Pending |
| ERR-07 | Any error | Has a stable `code`, and keeps the cause. | U | beta | Impl 6 | Pending |
| ERR-08 | Server error fields | `resultCode` and `errorCode` are preserved. | U | beta | Impl 6 | Covered |

## Connection

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| CON-01 | Handshake with negotiation | `RUNNING` only after `SetupAckRequest`. | U | beta | Runtime 3.1 | Covered |
| CON-02 | No `SetupAckRequest` in 5 seconds | The attempt is abandoned. | U | beta | Runtime 3.1 | Covered |
| CON-03 | Server without negotiation | Abilities are `UNKNOWN`, and setup completes. | U | beta | Runtime 4 | Covered |
| CON-04 | Client version | `Nacos-Node-Client:v<version>` is sent. | U | beta | Runtime 3.1 | Covered |
| CON-05 | Custom `contextPath` | Login uses it. | U | beta | Runtime 2 | Covered |
| CON-06 | Custom `grpcPortOffset` | The gRPC target uses it. | U | beta | Runtime 2 | Covered |
| CON-07 | `endpoint` refresh | A removed current server triggers reconnect. A failed refresh, including a non-200 address-server response, keeps the list. | U | beta | Runtime 2 | Covered |
| CON-08 | `endpoint` and `serverAddr` set | `endpoint` wins. | U | beta | Runtime 2 | Covered |
| CON-09 | Reconnect delay | Rotates servers, doubles to 60 seconds, and resets on success. | U | beta | Runtime 3.2 | Partial |
| CON-10 | `ConnectResetRequest` | It is acknowledged, and a listed target named by `serverIp`/`serverPort` is tried first. | U | beta | Runtime 3.2 | Covered |
| CON-11 | Error `301` | On the current connection, triggers reconnect, selects the next server, and retries the request within the budget. A late 301 from an old transport or epoch cannot close its healthy replacement or change its authentication/activity state. If the call still fails, Naming intent remains. | U | beta | Runtime 3.2, 3.5 | Partial |
| CON-12 | Half-open connection | The health check fails and the client reconnects. | U | beta | Runtime 3.3 | Covered |
| CON-13 | Request during an outage | Waits until `requestTimeout`, then `NacosConnectionError`. | U | beta | Runtime 3.5 | Pending |
| CON-14 | Connection drops with a request in flight | The runtime makes its bounded attempts; if they are exhausted, the call rejects with `NACOS_CONNECTION_LOST` as a result-unknown failure. | U | beta | Runtime 3.5 | Covered |
| CON-15 | Naming registration times out | The runtime makes the bounded attempts, the call rejects as result unknown, and the latest Naming intent stays for redo. | U | beta | Runtime 3.5, Naming 2.3 | Pending |
| CON-16 | Reconnect resets abilities | No value carries over. | U | beta | Runtime 4 | Covered |
| CON-17 | Server restart | The original clients recover. | R | rc | Runtime 3.2 | Pending |
| CON-18 | TLS with a private CA and with a client certificate | A real `@grpc/grpc-js` TLS fixture accepts a trusted CA and a valid client certificate; an untrusted CA, a hostname mismatch, and a missing or wrong client certificate map to `NacosConnectionError` and clean up the connection. | U, I | rc | Runtime 6 | Covered |
| CON-19 | Config write replay policy | A publish/cas whose attempt fails with a connection failure, unknown result, or protocol `ErrorResponse` is retried within the budget; a later successful attempt completes the call. If all attempts fail the call rejects. A CAS retry after an applied write may return `false`; this false negative is asserted on the call's final outcome. | U | beta | Runtime 3.5, Impl 5.1 | Covered |
| CON-20 | Protocol `ErrorResponse` and typed business failures | A protocol `ErrorResponse` is retried within the budget; a later success completes the call. If all attempts fail, the call rejects with the final server error and preserves its fields. A typed business response is returned to the domain layer and is not retried by the runtime. Attempt count and outcome are asserted. | U | beta | Runtime 3.5 | Covered |
| CON-21 | Read retry with mixed attempts | A Config query and a Naming query retry on a connection-class failure or a protocol `ErrorResponse` within the budget. A later success completes the call; an exhausted sequence rejects with the documented final error. Assert attempt count and final outcome. | U | beta | Runtime 3.5 | Covered |
| CON-22 | `getServerStatus()` | Reports UP and DOWN during normal operation, an outage, and recovery, and follows the public contract after `close()`. On gRPC it reads the current connection state without a request; querying status does not create a connection. | U, R | rc | Impl 5.2 | Partial |
| CON-26 | Caller-provided request timeout | A call whose `timeoutMs` is shorter than the configured `requestTimeout` stops retrying at the caller deadline, and a call whose `timeoutMs` is longer may use the retries up to that deadline, following Java `RpcClient#request`. | U | beta | Runtime 3.5 | Covered |

## Authentication

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| AUTH-01 | Read-write identity | The functional suite passes. | I | beta | Runtime 5.1 | Partial |
| AUTH-02 | v3 login | The v3 path is used. | U | beta | Runtime 5.1 | Covered |
| AUTH-03 | v3 answers 404 or 501 | Falls back to v1. | U | beta | Runtime 5.1 | Covered |
| AUTH-04 | Wrong password | `ready()` rejects with `NacosAuthError`, and the client stops. | I | beta | Runtime 5.4 | Covered |
| AUTH-05 | Anonymous, auth on | Calls reject with `NacosAuthError`. | I | beta | Impl 6 | Covered |
| AUTH-06 | Identity with no permission | Rejects. Not a timeout, empty data, or snapshot. | I | beta | Impl 6 | Covered |
| AUTH-07 | Read-only identity | Reads pass and writes reject. | I | beta | Impl 6 | Covered |
| AUTH-08 | Auth off on the server | No token header. No refresh runs. | U | beta | Runtime 5.1 | Covered |
| AUTH-09 | Token refresh timing | Refreshes inside the window, with jitter. | U | beta | Runtime 5.2 | Covered |
| AUTH-10 | Short token TTL | Reads, writes, registration, and subscription keep working. | R | beta | Runtime 5.2 | Partial |
| AUTH-11 | Refresh, server unreachable | Keeps the token and retries. | U | beta | Runtime 5.2 | Covered |
| AUTH-12 | Refresh, credentials rejected | `error` is emitted, and later requests reject. | U | beta | Runtime 5.2 | Covered |
| AUTH-13 | 403 response | The attempt that got the 403 fails and refresh is marked, at most once per 60 seconds. If the call ultimately fails it rejects with `NacosAuthError`; a later attempt after a successful refresh may complete the call. | U | beta | Runtime 5.2 | Covered |
| AUTH-14 | AK/SK over gRPC | Options match `aliyun_auth`, on Config and Naming. | U | beta | Runtime 5.3 | Covered |
| AUTH-15 | AK/SK on a real MSE instance | Works end to end. | I | ga | Runtime 5.3 | Documented gap |
| AUTH-16 | Secrets in logs and errors | Passwords, tokens, and keys do not appear. | U | beta | Impl 6 | Covered |
| AUTH-17 | Reconnect and redo | The same identity is kept, with no new client. | R | rc | Runtime 5 | Partial |

AUTH-15 needs an MSE account, which CI does not have. Maintainers have been asked to help at
rc. Without that, release notes must say that only signature vectors were tested. Dynamic
credential rotation (provider refresh, `Expiration` window, STS token updates) is covered by
unit tests; the real MSE end-to-end path is still unverified.

`AUTH-05`, `AUTH-06`, and `AUTH-07` now have dedicated integration cases in
`test/integration/grpc/auth_identities.test.ts`. The admin identity creates throwaway
users, roles, and permissions through the v3 console API, then removes them best-effort.
With the checksum-verified Nacos 3.3.0 archive's default user cache (`true`), the
standard full gRPC run on 2026-12-14 had 28 passing and two failures: AUTH-06/07
attempted login before newly created users reached the server cache. Direct HTTP
checks confirmed temporary HTTP 403 followed by successful login with the same
credentials. A temporary per-account readiness launcher yielded 30 passing;
explicitly disabling the archive's cache also yielded 30. These conditional
archive runs are not evidence that the unchanged CI image passes.

The official Docker `v3.3.0` release instead replaces the archive's properties
with its own template: `nacos.plugin.auth.nacos.caching.enabled` defaults to
`${NACOS_AUTH_CACHE_ENABLE:false}`. CI does not set that environment variable.
The exact Docker release commit is `b44baee7511751df79afcc381a4679a6d178afd5`;
its image index digest matches both the registry and GitHub CI run 49205998652:
`sha256:bf18e41d09efd4e72edc46b010d42dca49f776421413cb2637be1fff0d6ef90f`.
That historical run of PR head `99545e8` had 29 passing and one failure;
AUTH-06/07 passed, and the sole failure was `JSON.parse` on an already decoded
Naming push in `grpc_proxy.test.ts`. The repaired revision then ran the
unchanged full gRPC suite against that official image with the original CI
environment on 2026-12-14: 30 passing, 0 failing, including AUTH-06/07 and the
repaired decoded-push case. The run used Linux x64 Node 22.23.5 with amd64
emulation on an arm64 host; the container console became ready later than the
CI wait window, so the same bootstrap admin-password request was re-issued
once. No SDK auth behavior, CI cache option, or server configuration was
changed.

`AUTH-10` and `AUTH-17` stay `Partial`. CI does not configure a short token TTL, so a live
short-TTL run would need a dedicated server setup; the refresh window and the retry after a
failed refresh remain unit-only. Reconnect replay validation is covered by unit tests, but
the CI job cannot restart the server to exercise a real disconnect and redo cycle.

The gRPC credential options accept the Java-style aliases (`security.credentials`,
`security.credentials.url`, `ram.role.name`, `cache.security.credentials`, and
`time.to.refresh.in.millisecond`) with canonical names taking precedence, matching the HTTP
clients; unit tests also cover the cache switch and the configurable refresh window on
Config and Naming. With credential caching disabled the maintenance tick refetches even
before the refresh window, so a rotated endpoint key reaches later Config and Naming
requests. A reconnect login answered without a token now clears the previous token
and its refresh timer, while dynamic credentials keep rotating on the maintenance timer.

A missing or invalid `tokenTtl`, or a login body that is not valid JSON, now fails startup
as an internal login-response error: public `NacosConfigClient.ready()` and
`NacosNamingClient.ready()` reject. A refresh during normal operation keeps the previous
token and retries. Connection failures and server 5xx
answers keep the Config startup rule: `error` is emitted, `ready()` resolves, and the client
reconnects (Impl §3.1).

`CON-21` is `Covered`: a fake transport retries a Config query and a Naming query through the
domain proxies, and the existing generic sequences cover exhaustion.

## Wire Contract

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| WIRE-01 | Request and response JSON | Matches vectors generated by Java. | W | beta | Test 2.2 | Pending |
| WIRE-02 | Fields that default to `false` or `true` | `healthy` and `enabled` survive the codec. | W | beta | Test 2.2 | Covered |
| WIRE-03 | Type registry | Every request and response in use is registered, including `PersistentInstanceRequest`, `BatchInstanceRequest`, and `NotifySubscriberResponse`. | W | beta | Runtime 3.1 | Covered |
| WIRE-04 | AK/SK signatures | Match fixed vectors, including timestamp-only signatures for empty Config resources. | W | beta | Runtime 5.3 | Covered |

## Config

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| CFG-01 | Publish, then read | The content is returned. | I | beta | Impl 5.1 | Covered |
| CFG-02 | Remove, then read | Resolves `null`. | I | beta | Impl 5.1 | Covered |
| CFG-03 | Remove a missing config | Resolves `true`. | I | beta | Impl 5.1 | Covered |
| CFG-04 | Failover file exists | Wins over the server, and `localRead` is emitted. | U | rc | Config 4 | Covered |
| CFG-05 | Server query succeeds | The snapshot raw content and paired sidecar record are updated. | U | rc | Config 4 | Covered |
| CFG-06 | Server confirms missing | Resolves `null`, and the snapshot is removed. | U | rc | Config 4 | Covered |
| CFG-07 | Query fails, snapshot present | The snapshot is served, and `localRead` is emitted. | U | rc | Config 4 | Covered |
| CFG-08 | Query fails, no snapshot | Rejects. | U | rc | Config 4 | Covered |
| CFG-09 | 401 or 403 with a snapshot present | Rejects, and the snapshot is not used. | U | rc | Config 4 | Covered |
| CFG-10 | Filter fails on read | Rejects, and no other source is tried. | U | rc | Config 4 | Covered |
| CFG-11 | Change push | Query, then deliver. | U, I | rc | Config 6 | Covered |
| CFG-12 | `changedConfigs` in a listen response | Each changed key is queried. | U | rc | Config 6 | Covered |
| CFG-13 | Overlapping queries, either order | Only the newest commits. A stale pending snapshot save or delete restores the previous raw and sidecar files, including when the newer query fails, and offline reads see the restored value. | U | rc | Config 6 | Covered |
| CFG-14 | Periodic check and full sync | Run at 5 seconds and 3 minutes. | U | rc | Config 6 | Covered |
| CFG-15 | Entry using failover | Is not probed, and pushes are ignored. | U | rc | Config 6 | Covered |
| CFG-16 | Query or batch listen fails during sync | The record is unchanged and the entry stays not consistent; a failed full-sync listen is retried by the periodic check. | U | rc | Config 6 | Covered |
| CFG-17 | Server returns empty content, then is down after a restart | The empty string is served from the snapshot. | U | rc | Config 5 | Covered |
| CFG-18 | Config changes between `''` and missing | Each change is delivered, as `''` and `null`. | U | rc | Config 9.6 | Covered |
| CFG-19 | Authorization rejected, failover file present | The failover content is served. | U | rc | Config 4 | Covered |
| CFG-20 | `S -> F -> S`, server unchanged | Listener receives S, F, S. Overlapping periodic checks commit one failover transition once. | U | rc | Config 12 | Covered |
| CFG-21 | `S -> F1 -> F2 -> S` | Listener receives S, F1, F2, S. | U | rc | Config 12 | Covered |
| CFG-22 | `F` has the same md5 as `S` | No extra callback, and no stale marker. Removing `F` while the md5 matches still keeps recovery pending for a direct query. | U | rc | Config 12 | Covered |
| CFG-23 | Failover removed, server down | `F` stays effective. Recovery stays pending until a direct query succeeds or confirms absence, retries on reconnect, periodic sync, and full sync, and cannot be cleared by unchanged listen responses. Success updates source, snapshot and deliveries without duplicating an already-current listener; confirmed deletion delivers `null`. | U | rc | Config 12 | Covered |
| CFG-24 | Server config deleted during failover | After failover ends, the listener receives `null`. | U | rc | Config 12 | Covered |
| CFG-25 | Filter fails, second listener joins, filter recovers | Both receive the value with no new publish. | U | rc | Config 12 | Covered |
| CFG-26 | Slow filter for A, newer B commits, either order | The listener receives B. | U | rc | Config 12 | Covered |
| CFG-27 | Failed A, newer B with another data key | A's retry is cancelled, and the listener ends on B. | U | rc | Config 12 | Covered |
| CFG-28 | Filter pending, failover appears | `F` is delivered at once. The late result does not replace it. | U | rc | Config 12 | Covered |
| CFG-29 | Remove one listener during a retry | The others still recover; the retried listener reuses its transformed value without running the filter again. | U | rc | Config 12 | Covered |
| CFG-30 | Remove the last listener, or `close()`, during a retry | Timers are cleared, and late results are silent. A pending snapshot save is rolled back to the previous raw and sidecar files and does not alter offline reads. | U | rc | Config 12 | Covered |
| CFG-31 | Unsubscribe and subscribe during a filter call | The new subscription gets the value exactly once. | U | rc | Config 12 | Covered |
| CFG-32 | One listener throws | Others receive the value. The failed one stays due and its retry reuses the transformed value without running the filter again. | U | rc | Config 9.2 | Covered |
| CFG-35 | Two listeners, one rejects once, no new publish | The failed one receives the value on a retry without running the filter again. The other is not called again. | U | rc | Config 9.3 | Covered |
| CFG-36 | Same, with the filter failing first | Two cases. (a) The filter fails once and recovers; both callbacks succeed and each is invoked once. (b) The filter fails, then L1 rejects once and succeeds on retry; L1 is invoked twice and succeeds once, L2 is invoked once and succeeds once, and the filter runs only once. Invocations and successful deliveries are counted separately. | U | rc | Config 9.3 | Covered |
| CFG-37 | Same, newer value before the retry | The failed listener receives only the newer value. | U | rc | Config 9.3 | Covered |
| CFG-38 | Same, config deleted before the retry | The failed listener receives `null`. | U | rc | Config 9.3 | Covered |
| CFG-39 | Same, failover appears before the retry | The failed listener receives `F`. | U | rc | Config 9.3 | Covered |
| CFG-33 | Disconnect, config changes, reconnect | The listener receives the change. | U, R | rc | Config 12 | Partial |
| CFG-34 | Snapshot write fails, then the server is down | The previous complete raw and sidecar record is used; failed sidecar write or sidecar removal restores the prior pairing. | U | rc | Config 12 | Covered |
| CFG-40 | Filter order | Ascending `order`, then order of addition. | U | rc | Config 8 | Covered |
| CFG-41 | Filter with a duplicate name | Ignored. | U | rc | Config 8 | Covered |
| CFG-42 | `onPublish` fails | The call rejects and nothing is sent. | U | rc | Config 8 | Covered |
| CFG-43 | `onResponse` for each source | Runs with the right `source`. | U | rc | Config 8 | Covered |
| CFG-44 | Transformed content | Never reaches a snapshot or the cache record; a failed callback's retry may retain it only as that listener's delivery retry state. | U | rc | Config 2 | Covered |
| CFG-45 | Several listeners, one version | The filter runs once per attempt, and callback retries reuse transformed content without creating a new attempt. | U | rc | Config 9 | Covered |
| CFG-46 | `close()` with filters | Aborts running filters, calls `close` on each once, and clears filters so closed filters cannot run. | U | rc | Config 10 | Covered |
| CFG-47 | Non-retryable filter failure | No retry until `version` changes. | U | rc | Config 9.2 | Covered |
| CFG-48 | Retry delay | Starts at 1 second, caps at 60 seconds, and resets on a new `version`. Callback retries reuse transformed content without running the filter again; a new version runs the filter normally. | U | rc | Config 9.3 | Covered |
| CFG-49 | Listener busy, versions change | It receives only the latest when it finishes. | U | rc | Config 9.1 | Covered |
| CFG-50 | New listener, existing entry | Receives the current value without a new read. Others are undisturbed. | U | rc | Config 9.5 | Covered |
| CFG-51 | New listener, server confirms the config is missing | Receives `null` once, and no filter runs. A network failure with no snapshot is covered by CFG-64. | U | rc | Config 9.5 | Covered |
| CFG-52 | Config deleted | Listeners receive `null`. No filter runs. | U | rc | Config 9.6 | Covered |
| CFG-53 | Remote add and remove for one key | Reach the server in order. Batch sync listens share a per-key listen queue with un-listen: later tasks for those keys stay ordered while unrelated keys progress, and a held key does not block another key. A response from a stale connection epoch is discarded. | U | rc | Config 10 | Covered |
| CFG-54 | Failed listener removed before the retry | It is not called again, and the other listener is unaffected. | U | rc | Config 9.3 | Covered |
| CFG-55 | `close()` before a listener retry | No callback. Timers are cleared. | U | rc | Config 10 | Covered |
| CFG-56 | Listener fails every time | Retried with a delay capped at 60 seconds. Other listeners are not called again, and callback retries do not run the filter again. | U | rc | Config 9.3 | Covered |
| CFG-57 | Callback never settles, with a schedulable event loop | Not called again while the pending Promise is unsettled. One `NACOS_LISTENER_BLOCKED` error after 60 seconds. Others are unaffected. Synchronously blocking application code is not covered by this guarantee. | U | rc | Config 9.4 | Covered |
| CFG-58 | Callback settles after unsubscribe and subscribe again | Its outcome does not advance the new subscription. | U | rc | Config 9.4 | Covered |
| CFG-59 | Stub filter, records with and without `encryptedDataKey`, from each source | Each reaches the filter unchanged. The pipeline rejects none by itself. The combined failover-recovery test also uses a stub filter to verify the expected delivered value and deletion. Failover pairing compares actual content and Java-whitespace-trimmed key changes even with unchanged mtimes (preserving non-breaking spaces and BOM as key content), retries bounded unstable or transient-read pairs, accepts the optional generation manifest fence, rejects absent content while the manifest is present, and skips a stale key read when content is absent without a manifest. A persistent non-`ENOENT` or fence read error surfaces as `FailoverReadError`: `getConfig` rejects without fallback, while a subscription preserves its delivered state, fences that entry from snapshot/server fallback, queries, listens, and pushes until a later read resolves or confirms absence, retries on periodic checks and reconnect, and leaves other entries syncing. | U | rc | Config 11 | Covered |
| CFG-60 | Content and `encryptedDataKey` saved, then read from the snapshot | They come back as the same pair from raw plus sidecar storage; deleting removes both, and a direct raw save clears any stale sidecar. | U | rc | Config 11 | Covered |
| CFG-61 | Stub filter fails asynchronously, from each source | No listener progress advances. | U | rc | Config 11 | Covered |
| CFG-62 | New listener, failover file exists | The failover content is effective, filters run, the listener receives it once, and `localRead` is emitted once. | U | rc | Config 9.5 | Covered |
| CFG-63 | New listener, network fails, snapshot present | The snapshot is effective, filters run, the listener receives it once, and `localRead` is emitted. After recovery the server value is committed and delivered when it differs. | U, R | rc | Config 9.5 | Partial |
| CFG-64 | New listener, network fails, no snapshot | The listener is not called and the failure goes to `error`. On connect or periodic sync the entry is queried directly; the first successful query delivers the first callback. | U, R | rc | Config 6, 9.5 | Partial |
| CFG-65 | New listener, 401 or 403, snapshot present | The snapshot is not used, the listener is not called, and the failure goes to `error`. | U | rc | Config 9.5 | Covered |
| CFG-66 | New listener, 401 or 403, failover present | The failover content is effective, filters run, and the listener receives it once. | U | rc | Config 9.5 | Covered |
| CFG-67 | New listener, server returns empty content | The listener receives `''` once, filters run, and it is distinct from `null`. | U | rc | Config 9.5 | Covered |
| CFG-68 | Stub filter `onPublish` for publish and CAS | The transformed content and optional metadata are what `publishSingle` and `publishConfigCas` send. The CAS comparison value is unchanged, and a filter failure sends no request. | U, I | rc | Config 8 | Covered |
| CFG-70 | Stale listen response after a newer query failure | The failed query state stays effective; the stale response cannot restore consistency, clear the listen md5, or start a query. | U | rc | Config 6 | Covered |
| CFG-71 | Query, seed, or query failure started before disconnect | Its result or failure is dropped and cannot commit, report, save a snapshot, or register a listen after the disconnect. A pending snapshot save or delete rolls back to the previous raw and sidecar files. | U | rc | Config 6 | Covered |
| CFG-72 | Push from an old connection epoch, and public push ACK handling | Every ACK echoes the original `requestId`, and a throwing public `configChanged` observer is reported through `error` without suppressing ACK or delivery. A stale-epoch push is otherwise ignored with no query, state change, error, or forwarded public `configChanged` event; its ACK goes only to its writable origin stream, never a new or closed one. Unsubscribed pushes are acknowledged without query or delivery. | U | rc | Config 6 | Covered |
| CFG-73 | Raw config JSON that looks like snapshot metadata | Preserved unchanged through server storage and snapshot fallback, including legacy 2.6.x raw snapshot files. | U | rc | Config 5 | Covered |
| CFG-74 | Direct `getConfig` response from an old connection epoch | Not saved or returned as server content. Ownership is rechecked before and after snapshot disk I/O: a stale save or delete rolls back the previous raw and sidecar files, the snapshot is served when present, and the error is reported. `close()` during the save also rolls back and rejects. | U | rc | Config 4 | Covered |
| CFG-75 | Captured push handler runs after `close()` | Acknowledged with its original `requestId` without emitting the public `configChanged` event; no query, state change, closed-stream write, or listener call. | U | rc | Config 6, 10 | Covered |

Config coverage notes: `CFG-33`, `CFG-63`, and `CFG-64` are `Partial` because their unit
layer is covered in CI (`config_pipeline_sync.test.ts` and
`config_pipeline_subscribe.test.ts`), but the reliability job that restarts a real server is
not part of default CI. `CFG-52` has a dedicated test in
`config_pipeline_delivery.test.ts` verifying that a confirmed deletion delivers `null` to
listeners without running filters. `CFG-59` has a dedicated test in the same file verifying
that server and snapshot records, with and without `encryptedDataKey`, and failover records
reach the stub filter unchanged. Failover records are read as a content file plus its
`encrypted-data-key` sidecar, so they reach the filter with or without a data key. `CFG-11`
and `CFG-68` are `Covered` because their unit tests and the
real-server cases in `test/integration/grpc/config_pipeline.test.ts` run in CI.

## Encryption

These are plugin tests. The pipeline itself is tested with stub filters in CFG-59 to CFG-61.

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| ENC-01 | Envelope `cipher-kms-aes-128-` and `cipher-kms-aes-256-` | Encrypts and decrypts with a data key, preserving leading UTF-8 BOM plaintext. | U | kms | KMS 2 | Covered |
| ENC-02 | Direct `cipher-` | Decrypts with no data key. | U | kms | KMS 2 | Covered |
| ENC-03 | Envelope record without a data key | Fails as non-retryable; Java `StringUtils.isBlank` whitespace counts as missing, while non-breaking space or BOM does not. | U | kms | KMS 3 | Covered |
| ENC-04 | KMS outage | Fails as retryable, aborts pending attempts, and recovers. A listener callback retry does not call KMS `Decrypt` again for the same version, while a new listener still decrypts. | U | kms | KMS 3 | Covered |
| ENC-05 | Malformed data key or ciphertext, non-object or blank provider output, invalid KMS client configuration, missing KMS region/endpoint, or a permanent KMS cloud error | Fails as non-retryable without repeated cloud calls for the same version. Non-object `GenerateDataKey` results, blank provider EDK or direct `Encrypt` results are rejected while preserving Java blank semantics; blank or non-string error-code candidates do not hide a later permanent code; an invalid `kmsClientFactory` result is rejected once and remembered; a built-in client with neither an endpoint nor an explicit/fallback region fails once before loading KMS. | U | kms | KMS 3 | Covered |
| ENC-06 | Publish, including CAS | Encrypts, sets the data key in envelope mode, protects the effective key id including the default alias, rejects a missing or blank `DescribeKey` ARN as a failed protection attempt, and retries failed key protection on a later publish. Blank provider output rejects before any publish/CAS write and the previous config remains readable; region-only, endpoint-only, resolved signature-region and provider-region settings work, blank or non-string `signatureRegionId` values fall back instead of shadowing a valid region, while plain config and injected clients need neither. | U | kms | KMS 2 | Covered |
| ENC-07 | Data written by Java, Go, and Python | Envelope ciphertext, including a leading UTF-8 BOM, decrypts; Node output matches the shared wire format. | W | kms | KMS 2 | Covered |
| ENC-08 | Failover record | Decrypts with its matching data key; missing envelope key fails. Actual content or trimmed key changes with unchanged mtimes are detected, a key-only correction is delivered once, transient read errors preserve and retry, a delivered B cancels a stale A retry, and coordinated updates in either write order or paused mixed pairs never reach the filter; a pending read suspends new deliveries, cancels retries, invalidates in-flight results, resumes the same version once readable, and stops on unsubscribe or close. | U | kms | KMS 4 | Covered |
| ENC-09 | Not a `cipher-` record, or blank content | Passes through unchanged; blank follows Java `StringUtils.isBlank` semantics. | U | kms | KMS 1 | Covered |

## Naming

Remote subscribe/unsubscribe, push ACK and redo lifecycle for these rows stays in
[#171](https://github.com/nacos-group/nacos-sdk-nodejs/issues/171). Ordinary-user
identities and the wider server matrix stay in
[#168](https://github.com/nacos-group/nacos-sdk-nodejs/issues/168) and
[#170](https://github.com/nacos-group/nacos-sdk-nodejs/issues/170).

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| NAM-01 | Register, then discover with default parameters | The instance is returned. | I | beta | Naming 1 | Covered |
| NAM-02 | Subscribe with default parameters | The listener receives the instance. | I | beta | Naming 1 | Covered |
| NAM-03 | `selectInstances`, `selectOneHealthyInstance` | Filter by health, enabled state, and weight. | U, I | beta | Naming 3 | Partial |
| NAM-04 | `subscribe: false` | Queries the server, and leaves the cache unchanged. A successful response without serviceInfo or with missing, null, or non-array hosts rejects instead of fabricating an empty service; explicit hosts: [] succeeds without changing an existing subscription. | U | rc | Naming 3 | Covered |
| NAM-05 | Discovery fails, nothing cached | Rejects. | U | rc | Naming 3 | Covered |
| NAM-06 | Connection down, view cached | The cached view is served and the refresh failure reaches `error`. | U | rc | Naming 3 | Covered |
| NAM-10 | Two instances of one service, one client | Both are visible. | I | rc | Naming 2.2 | Covered |
| NAM-11 | Deregister one of two | The other stays. | I | rc | Naming 2.2 | Covered |
| NAM-12 | Register the same `ip:port` again | Replaces that instance. | U | rc | Naming 2.2 | Covered |
| NAM-13 | `batchRegisterInstance` | Replaces the set. | I | rc | Naming 2.2 | Covered |
| NAM-14 | `batchDeregisterInstance` | Removes by `ip` and `port`, and keeps the rest. | I | rc | Naming 2.2 | Covered |
| NAM-15 | Concurrent calls for one service | Run in order, and the final set is correct. A superseded registration and queued redo cannot discard an explicit cancellation or replace the queue before it sends. Public calls verify the final server set independently of the cache. | U | rc | Naming 2.2, 2.4, 6.2 | Covered |
| NAM-16 | Persistent instance | The server shows `ephemeral=false`, and it survives `close()`. | I | rc | Naming 2.1 | Covered |
| NAM-17 | Persistent instance, ability absent | Goes over HTTP. | U | rc | Naming 2.1 | Covered |
| NAM-18 | Register rejected by the server | The call rejects, the latest intent stays, and redo retries later. | U | rc | Naming 2.3, 6.2 | Covered |
| NAM-19 | Register fails, connection down | The call rejects, the latest intent stays, and redo registers after reconnect. | U | rc | Naming 2.3 | Covered |
| NAM-20 | Deregister a missing instance | Succeeds. | I | rc | Naming 2.4 | Covered |
| NAM-21 | Deregister during an outage | The instance is gone after reconnect. Public-client controlled events and manual Nacos 3.2/3.3 restarts verify offline removal, direct server state, original-listener recovery, and a later changed push. The passing 3.3 restart keeps auth enabled and sets `nacos.plugin.auth.nacos.caching.enabled=false`; with the archive's default user cache, early login HTTP 403 still stops auth recovery. CI restart coverage remains pending. | U, R | rc | Naming 2.4 | Partial |
| NAM-22 | Deregister an ephemeral instance | It is gone, and the record is removed. | I | rc | Naming 2.4 | Covered |
| NAM-23 | Deregister a persistent instance | Uses the persistent path, not `InstanceRequest`. | I | rc | Naming 2.4 | Covered |
| NAM-24 | Deregister a persistent instance, ability absent | Goes over HTTP. | U | rc | Naming 2.1 | Covered |
| NAM-25 | Deregister rejected by the server | The call rejects; the removal intent stays and the confirmed registration is preserved; redo retries the remote removal, never a local `REMOVE` or a re-registration. Verify the record state and the next redo request. | U | rc | Naming 2.4, 6.2 | Covered |
| NAM-26 | Deregister fails on a live connection, from a confirmed registration | The call rejects, the confirmation is preserved, redo selects the remote removal, retries until confirmed, and the eventual remote state is checked. A registration success remains confirmed even if removal intent changed its revision while the request was in flight. | U | rc | Naming 2.4, 6.1 | Covered |
| NAM-27 | Disconnect during deregistration | The instance is not registered again after reconnect. | U, R | rc | Naming 2.4 | Partial |
| NAM-28 | Remove one member after a batch, then reconnect | The others return, and the removed one does not. | U, R | rc | Naming 2.4 | Partial |
| NAM-29 | Persistent deregistration retry | The delegate issues one transport request per logical call and a thrown failure rejects; the runtime retry budget is covered by CON-14 (`rpc_client_retry`). No background redo record exists, so reconnect does not re-register or deregister the instance. | U | rc | Naming 2.4, Runtime 3.5 | Covered |
| NAM-33 | Register again during a pending removal | The instance stays registered. | U | rc | Naming 2.4 | Covered |
| NAM-30 | Invalid view, `hosts` missing | Missing, null, and non-array `hosts` remain distinguishable after raw payload decoding and are ignored without clearing the cache or notifying listeners; a decoded push receives a success ACK. Explicit `hosts: []` clears the cache and notifies. Subscribe responses use the same cache acceptance rules. A cold subscribe response without usable `hosts` does not establish a view: discovery rejects instead of returning `[]`, the next discovery or redo sends a fresh subscribe, and a valid response recovers the view. A warm cache survives an unusable resubscribe response; only explicit `hosts: []` establishes a usable empty view. | U, W | rc | Naming 4.1 | Covered |
| NAM-31 | Cluster filter | Filters locally for reads and listeners. | U | rc | Naming 4 | Covered |
| NAM-32 | No polling on gRPC | No periodic query. | U | rc | Naming 4 | Covered |
| NAM-40 | Two listeners on one service | One server subscription. | U | rc | Naming 5 | Covered |
| NAM-41 | Last listener removed | One unsubscribe request. | U | rc | Naming 5 | Covered |
| NAM-42 | New listener | Receives the current view once, including an empty one. | U | rc | Naming 5 | Covered |
| NAM-43 | Other cluster changes | A filtered listener is not called. | U | rc | Naming 5 | Covered |
| NAM-44 | Listener throws | Others still run, the ACK is still sent, the cache is not rolled back, and there is no retry. | U | rc | Naming 5 | Covered |
| NAM-45 | After `unSubscribe` or `close()` | The listener is not called. | U | rc | Naming 5 | Covered |
| NAM-46 | Subscribe request fails | `error` is emitted, and redo retries. A failed background redo reports one `error` event and successful recovery on the next pass emits none. | U | rc | Naming 5 | Covered |
| NAM-50 | Reconnect with instances and subscriptions | All are restored. | U, R | rc | Naming 6 | Partial |
| NAM-51 | Late response from an old connection | A successful retry is confirmed with the connection that served it: cold discovery, single registration, and batch registration all retain the view or registration after a 301 retry on the new connection. After a failed removal of a retried registration, the confirmed state and removal intent stay recorded and redo sends the removal instead of dropping the record. A genuinely late successful response from the old connection leaves the record unconfirmed and the cold cache empty; redo sends the operation on the new connection and confirms it there. | U | rc | Naming 6.1 | Covered |
| NAM-52 | Redo fails once | Succeeds on a later run, and the timer keeps running. | U | rc | Naming 6.2 | Covered |
| NAM-53 | Disconnected | The redo task does nothing. | U | rc | Naming 6.2 | Covered |
| NAM-54 | Disconnect, instances change, reconnect | Listeners receive the change. | U, R | rc | Naming 6.2 | Partial |
| NAM-55 | Redo events | `redoPending` only if needed, then `redoRestored`. | U | rc | Naming 6.3 | Covered |
| NAM-56 | Persistent instance on reconnect | Not re-registered. | U | rc | Naming 6 | Covered |
| NAM-57 | `close()` during redo | Timers stop, and no late callback. | U | rc | Naming 7 | Covered |
| NAM-58 | `close()` | Sends no deregister request. | U | rc | Naming 7 | Covered |
| NAM-59 | Invalid local arguments | Missing, blank, or whitespace-only `serviceName` or explicitly supplied `groupName`, and invalid instance addresses, reject with `NacosValidationError` before any request, redo record, subscription, cache change, or listener registration. An omitted group still defaults to `DEFAULT_GROUP`. | U | rc | Naming 1.1, 2 | Covered |
| NAM-60 | Register fails, then connectivity or permissions recover | The call rejects, the intent stays, and redo registers the instance later. | U, R | rc | Naming 2.3, 6.2 | Partial |
| NAM-61 | Batch and ordering | Single → multiple → one → empty; automatic batching remains sticky through shrink, reconnect, and empty-set clearing; a failed batch; deregister then register; late response from an old epoch. Both completion orders end at the latest intent and the correct members. | U | rc | Naming 2.3, 2.4, 2.2 | Covered |
| NAM-62 | `getAllInstances → subscribe(L) → unSubscribe(L) → getAllInstances` | Initial discovery subscribes; L shares the subscription; removing the last listener unsubscribes and retains the cache; the final discovery restores the server subscription. Remote subscribe/unsubscribe operations and cache state are asserted separately. A later service change updates the cache and is visible to later discovery calls, while L is not called again. An explicit `subscribe(L)` afterwards is a new registration, and a different listener `L2` receives its specified notifications while L remains removed. | U, I | rc | Naming 3, 5 | Partial |
| NAM-63 | Resubscription fails | With a cached view the allowed view is returned; with no cache the call rejects. Both keep the recovery intent and see new data after recovery. | U, R | rc | Naming 3, 5 | Partial |
| NAM-64 | Multiple cluster-filtered listeners | One server subscription; removing one listener keeps the others subscribed and notified. The same callback registered for two clusters is removed only for the requested cluster; listener-less removal also preserves entries for other clusters. | U | rc | Naming 5 | Covered |
| NAM-65 | `subscribe: false` | Queries the server without creating a lasting subscription and without disturbing an existing listener subscription. | U | rc | Naming 3 | Covered |
| NAM-66 | Normal valid push | The view is accepted, the cache is updated, notification is scheduled, and the outbound `NotifySubscriberResponse` is observed with its type, request ID, and result. Encoding is checked with a fixed vector. Public-client controlled-stream tests capture the actual outbound write and count, not only a direct handler return. Real-server tests establish the subscription before registration and require the later changed push, not only the initial subscribe response. | U, W, I | rc | Naming 4.1, 5 | Covered |
| NAM-67 | Listener returns a pending Promise | The ACK is sent and the accepted cache is readable while the Promise is unsettled. Later settle or reject does not change or repeat that ACK. The public client's controlled stream records one outbound write with the request ID and result before the listener settles. | U | rc | Naming 5 | Covered |
| NAM-68 | Listener throws or rejects | The ACK is sent, the failure goes to `error`, the accepted cache is not rolled back, and Config-style retry is not introduced. The public-client controlled stream records one success write for a throw and for a rejection with the accepted cache retained. | U | rc | Naming 5 | Covered |
| NAM-69 | Duplicate push, malformed view, stale epoch, push after unsubscribe | Each case follows section 4.1; a decoded view gets a success ACK, and no removed listener starts a new callback. A public-client controlled stream observes the outbound success ACK for duplicate and post-unsubscribe pushes, and one `ErrorResponse` tied to the malformed request ID. A delayed push frame on an old stream is rejected after a reset, both before and after the new subscription is confirmed, without updating the cache or notifying the listener; if that originating old stream is still writable it receives exactly one successful `NotifySubscriberResponse` for each delayed frame, and the new stream receives none. Once the old stream is no longer writable, no stream receives an ACK. Later pushes on the new stream still update the cache and ACK there. Unit-only evidence. | U | rc | Naming 4.1, 5 | Covered |
| NAM-70 | Unsubscribe fails, resubscribe before the old unsubscribe completes, a late cleanup or redo response, `close()`, or unsubscribe during dispatch | Both completion orders; the latest intent wins, old work does not advance the new subscription, no removed listener starts a callback, an already executing callback is not forcibly interrupted, and no write is required on an already closed stream. Cancellation before and after request dispatch is tested; a replacement listener queued before dispatch does not receive the obsolete subscribe view. When the last listener is removed while the first subscribe is in flight and removal fails, the confirmed remote state stays recorded across failed redo passes, redo retries cleanup until confirmed, a successful cleanup is not duplicated, and the removed listener is not revived. Discovery during pending unsubscribe queues a fresh subscribe after either success or failure; public-client controlled promises and a callback dispatch barrier cover discovery started before and after unsubscribe success or failure, asserting the final cache and that the removed listener stays silent. Obsolete records cannot send unsubscribe against a replacement subscription. A confirmed subscription survives failed unsubscribe, failed replacement subscribe, and failed final cleanup on the same connection; redo still sends unsubscribe. A replacement generation that is unconfirmed retries subscribe even with a warm cache and retained remote confirmation, without accepting pushes before renewal succeeds. A removed listener stays removed after connectivity recovery; retained cleanup intent must not recreate it. | U | rc | Naming 3, 5, 6.2 | Covered |
| NAM-72 | Registration may have applied without a confirmed response, then deregistration fails | The direct deregistration is attempted, and the documented Java-compatible state transitions occur. No stronger surviving-connection cleanup guarantee is asserted. | U | rc | Naming 2.4, 6.2 | Covered |
| NAM-73 | `ServiceInfo` grouped key | `new ServiceInfo({ name, groupName, clusters }).getKey()` and `toString()` return `group@@name@@clusters` when `name` is not already grouped, and do not double-prefix a grouped `name` or an empty `groupName`. `ServiceInfo.fromKey()` round-trips grouped keys, while static `ServiceInfo.getKey(name, clusters)` keeps joining only its two arguments. | U | beta | Java `ServiceInfo#getKey` | Covered |
| NAM-71 | `selectOneHealthyInstance` boundaries | No eligible instance returns `null`; one eligible instance returns it; weighted selection uses controlled randomness at the weight boundaries. | U | beta | Impl 5.2 | Pending |
| NAM-74 | Instance weight | An omitted weight defaults to `1`; an explicit `0` stays `0` in the model, the wire request, and the desired registration state, matching Java `Instance`. | U | rc | Naming 2 | Covered |
| NAM-76 | Nested instance service name compatibility prefix | A nested `instance.serviceName` containing `@@` must have the argument group as its prefix; a match is stripped to the plain name for storage, wire requests, redo, and HTTP fallback, while a mismatch rejects with `NacosValidationError` before intent or request across single/batch register and deregister and both persistent routes. The SDK records and sends its own copy, including metadata, for plain, absent, and prefixed names, so mutating a caller-owned `Instance` after success cannot change reconnect redo, later removal, or a persistent HTTP send waiting for readiness. | U | rc | Naming 2 | Covered |

#171 note: the repaired revision was revalidated on 2026-12-14 against isolated
Nacos 3.2 and the checksum-verified official Nacos 3.3.0 archive. On each server,
`test/integration/grpc/naming_lifecycle.test.ts`,
`test/integration/grpc/naming_client_grpc.test.ts`, and
`test/integration/grpc/grpc_proxy.test.ts` had 10 passing total, including a later
changed push after subscription. Separate 3.2 and 3.3 container restarts verified
NAM-21 offline removal, the remaining server publication, original-listener
recovery, and a later changed push. The passing 3.3 restart kept authentication
enabled and set `nacos.plugin.auth.nacos.caching.enabled=false`; the same
configuration also passed all 30 standard gRPC integration cases. With the
archive's default user cache, the 3.3 restart still fails: early login HTTP 403
causes the existing auth runtime to shut down recovery, although the same
credentials work once startup settles. No SDK auth behavior was changed.
NAM-21 stays `Partial` because default-cache startup recovery remains unresolved
and the restart probes are not automated in CI. NAM-71 remains `Pending` because
it needs a real-server selection fixture.

## Client Isolation

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| ISO-01 | Two clients, two namespaces, one process | No data crosses. | I | beta | Arch 5 | Covered |
| ISO-02 | Two clients, two servers, one process | Each reaches its own server. | R | beta | Arch 5 | Partial |
| ISO-03 | Two processes, two servers | Each reaches its own server. | R | beta | Arch 5 | Partial |
| ISO-04 | Two identities, one process | Tokens are not shared. | I | beta | Arch 5 | Partial |
| ISO-05 | Closing one client | The other keeps working. | I | beta | Arch 5 | Covered |
| ISO-06 | Explicit `options.cluster` | Sharing stays, and the name includes address, namespace, and username. | U | beta | Arch 5 | Covered |

ISO-06 depends on the pending decision in the Architecture Spec.

## HTTP Regression

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| HTTP-01 | Existing HTTP suite on 2.5.5 | Passes, with 2.x behavior. | U, I | beta | Impl 8 | Partial |
| HTTP-02 | Legacy config APIs on HTTP | Legacy APIs keep HTTP-only behavior; an AK/SK listener request signs an empty resource with the timestamp only. | I | beta | Impl 5.3 | Partial |
| HTTP-03 | New API on HTTP | Rejects with `NacosUnsupportedError`. | U | rc | Impl 8 | Covered |

## Migration

These scenarios use released 2.6.3 as the baseline, not `master`.

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| MIG-01 | 2.6.x usage with only the package changed | Config and naming work on the default transport. | I | rc | Impl 9.1 | Pending |
| MIG-02 | gRPC port not reachable | `ready()` fails as defined for each client. | I | rc | Impl 9.1 | Pending |
| MIG-03 | `transport: 'http'` | Writes, legacy APIs, and listeners behave as in 2.6.3. | I | rc | Impl 9.1 | Partial |
| MIG-04 | Snapshot written by 2.6.3 | 3.0 reads it, including an empty file. | U | rc | Config 5 | Covered |
| MIG-05 | `publishSingle`, `remove` on gRPC | `true` on success and rejection on failure, as in 2.6.3. | U | rc | Impl 9.1 | Pending |
| MIG-06 | First delivery and deletion on gRPC | Match 2.6.3: the current value at once, and `null` on deletion. | U | rc | Impl 9.1 | Covered |
| MIG-07 | Several instances of one service on gRPC | Both stay, as in 2.6.3 over HTTP. | I | rc | Impl 9.1 | Covered |

`MIG-04` and `MIG-06` are `Covered`: `test/unit/config/snapshot.test.ts` checks empty
snapshot files, `test/unit/config/config_pipeline_read.test.ts` (`CFG-73`) checks that raw
2.6.x snapshot files, including JSON-looking content, are read unchanged without a sidecar,
and `test/unit/config/snapshot_record.test.ts` checks the sidecar format does not reinterpret
raw content. First delivery and deletion on gRPC are verified by the `CFG-50`, `CFG-51`,
`CFG-62`, `CFG-63`, `CFG-38`, and `CFG-11` tests.

## Packaging

| ID | Scenario | Expected | Layer | Gate | Rule | Status |
| --- | --- | --- | --- | --- | --- | --- |
| PKG-01 | `require` and `import` of each entry point | Export only the explicit public client/model list; internal implementation symbols are absent. | P | beta | Impl 2 | Covered |
| PKG-02 | Strict consumers with `moduleResolution` `node` and `node16`, without `skipLibCheck` | Valid public calls, inherited lifecycle/event members, and async decoders compile; invalid arguments, options, loggers, listeners, unchecked nullable callback values, and internal imports are rejected through each applicable new and bridge entry. | P | beta | Impl 2 | Covered |
| PKG-03 | Internal paths | Not reachable through `exports`. | P | beta | Arch 3 | Covered |
| PKG-04 | Install from the tarball, no workspace | No missing file or dependency. | P | beta | Impl 2 | Covered |
| PKG-05 | Node.js outside the declared range | The declared `engines` range covers the supported versions, and an `engine-strict` fixture rejects installing on an older Node. Default-install behavior is unchanged. | P | beta | Impl 2 | Covered |
| PKG-06 | `@nacos-group/sdk-proto` | Is a regular pinned dependency, and a missing codec fails at load. | P | beta | Impl 2 | Covered |
| PKG-07 | Bridges `nacos`, `nacos-naming`, `nacos-config` | Re-export `@nacos-group/client`. | P | rc | Impl 2 | Covered |
| PKG-08 | No encryption plugin installed | The client loads and the pipeline works. | P | rc | Config 11 | Covered |
