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

# Node.js SDK Coverage Registry

This registry maps every public API to the scenarios that cover it. The
[Scenario Matrix](./SCENARIOS.md) holds the status of each scenario. A public API is complete
only when all of its scenarios are `Covered` or `Documented gap`.

Update this file in the same PR as any change to the public surface.

## Config Client

| API | Scenarios |
| --- | --- |
| `new NacosConfigClient()` | LC-01, LC-08, LC-09, BND-02, BND-05 |
| `ready()` | LC-02, LC-04, AUTH-04 |
| `getConfig` | CFG-01, CFG-02, CFG-04, CFG-05, CFG-06, CFG-07, CFG-08, CFG-09, CFG-10, BND-01, AUTH-05, AUTH-06 |
| `subscribe` | CFG-11, CFG-12, CFG-20, CFG-25, CFG-33, CFG-35, CFG-36, CFG-37, CFG-38, CFG-39, CFG-49, CFG-50, CFG-51, CFG-52, CFG-56, CFG-57, CFG-62, CFG-63, CFG-64, CFG-65, CFG-66, CFG-67 |
| `unSubscribe` | CFG-29, CFG-30, CFG-31, CFG-53, CFG-54, CFG-58 |
| `publishSingle` | CFG-01, CFG-42, CFG-68, ERR-01, CON-19, CON-20, BND-01, AUTH-07 |
| `publishConfigCas` | CFG-42, CFG-68, ERR-03, ERR-08, CON-19, CON-20 |
| `remove` | CFG-02, CFG-03, ERR-02, CON-19, AUTH-07 |
| `addConfigFilter` | CFG-40, CFG-41, CFG-42, CFG-43, CFG-44, CFG-45, CFG-46, CFG-47, CFG-59, CFG-60, CFG-61, CFG-68 |
| `close()` | LC-05, LC-06, LC-07, CFG-30, CFG-46, CFG-55 |
| `getCurrentUnit`, `getAllUnits`, `publishToAllUnit`, `removeToAllUnit`, `getConfigs`, `batchGetConfig`, `batchQuery`, `publishAggr`, `removeAggr` | ERR-04, HTTP-02 |

## Naming Client

| API | Scenarios |
| --- | --- |
| `new NacosNamingClient()` | LC-01, LC-08, BND-02, BND-05 |
| `ready()` | LC-02, LC-03, AUTH-04 |
| `registerInstance` | NAM-01, NAM-10, NAM-12, NAM-15, NAM-16, NAM-17, NAM-18, NAM-19, NAM-29, NAM-51, NAM-56, NAM-59, NAM-60, NAM-61, CON-15, BND-03, MIG-07, LC-06 |
| `deregisterInstance` | NAM-11, NAM-20, NAM-21, NAM-22, NAM-23, NAM-24, NAM-25, NAM-26, NAM-27, NAM-29, NAM-33, NAM-61, NAM-72, LC-06 |
| `batchRegisterInstance` | NAM-13, NAM-61, BND-04, LC-06 |
| `batchDeregisterInstance` | NAM-14, NAM-28, NAM-61, BND-04, LC-06 |
| `getAllInstances` | NAM-01, NAM-04, NAM-05, NAM-06, NAM-30, NAM-31, NAM-51, NAM-62, NAM-63, NAM-65, LC-06 |
| `selectInstances` | NAM-03, NAM-31 |
| `selectOneHealthyInstance` | NAM-03, NAM-71 |
| `subscribe` | NAM-02, NAM-30, NAM-40, NAM-42, NAM-43, NAM-44, NAM-46, NAM-62, NAM-64, NAM-66, NAM-67, NAM-68, NAM-69, NAM-70, LC-06 |
| `unSubscribe` | NAM-41, NAM-45, NAM-62, NAM-64, NAM-70 |
| `getServerStatus` | LC-02, CON-22 |
| `close()` | LC-05, LC-06, LC-07, NAM-57, NAM-58 |

## Options

| Option | Scenarios |
| --- | --- |
| `serverAddr`, `endpoint` | BND-02, CON-07, CON-08 |
| `contextPath` | CON-05 |
| `namespace` | LC-09, ISO-01 |
| `username`, `password` | AUTH-01, AUTH-04, ISO-04 |
| `accessKey`, `secretKey`, `ramRoleName`, `signatureRegionId` | AUTH-14, AUTH-15, WIRE-04 |
| `accessKeyId`, `accessKeySecret`, `securityToken`, `alibabaCloud*`, `securityCredentials`, `securityCredentialsUrl`, credential providers | AUTH-14, WIRE-04. Includes rotation on the maintenance timer, `Expiration`-based refresh, per-URL caching for metadata credentials, and keeping static AK/SK off that timer. |
| `ssl`, `tls` | CON-18 |
| `grpcPortOffset` | CON-06 |
| `requestTimeout` | CON-13, CON-15 |
| `transport` | BND-05, HTTP-01, HTTP-03 |
| `logger` | LC-08, AUTH-16 |
| `cacheDir` | CFG-05, LC-09 |

## Errors And Events

| Surface | Scenarios |
| --- | --- |
| `NacosConnectionError` | CON-13, CON-18 |
| `NacosTimeoutError` | CON-14, CON-15 |
| `NacosServerError` | ERR-01, ERR-02, ERR-08 |
| `NacosAuthError` | AUTH-04, AUTH-05, AUTH-06, AUTH-07, AUTH-13, CFG-09 |
| `NacosValidationError` | BND-01, BND-03, BND-04 |
| `NacosUnsupportedError` | ERR-04, HTTP-03 |
| `NacosErrorCode.LISTENER_BLOCKED` | CFG-57 (`NACOS_LISTENER_BLOCKED`; one blocked-callback error after 60 seconds) |
| `error` event | ERR-06, LC-04, AUTH-12, NAM-46, NAM-68, CFG-57, CFG-64, CFG-65 |
| `localRead` event | CFG-04, CFG-07, CFG-10, CFG-17, CFG-19, CFG-34, CFG-62, CFG-63, CFG-66, LC-04 |
| `redoPending`, `redoRestored` events | NAM-55 |

## Entry Points

| Entry | Scenarios |
| --- | --- |
| `@nacos-group/client` | PKG-01, PKG-02, PKG-04 |
| `@nacos-group/client/naming` | PKG-01, PKG-02 |
| `@nacos-group/client/config` | PKG-01, PKG-02 |
| `nacos`, `nacos-naming`, `nacos-config` | PKG-07 |

## Runtime Behavior

These scenarios have no single public method. They cover behavior that every call depends on.

| Behavior | Scenarios |
| --- | --- |
| Handshake and abilities | CON-01, CON-02, CON-03, CON-04, CON-16 |
| Reconnect and health | CON-09, CON-10, CON-11, CON-12, CON-17 |
| Request replay policy | CON-14, CON-15, CON-19, CON-20, CON-21 |
| TLS handshake | CON-18 |
| Login and token refresh | AUTH-02, AUTH-03, AUTH-04, AUTH-08, AUTH-09, AUTH-10, AUTH-11, AUTH-13, AUTH-16, AUTH-17 |
| Error model | ERR-05, ERR-07 |
| Wire compatibility | WIRE-01, WIRE-02, WIRE-03, WIRE-04 |
| Config sync and delivery | CFG-14, CFG-17, CFG-18, CFG-19, CFG-21, CFG-22, CFG-24, CFG-26, CFG-27, CFG-28, CFG-34, CFG-48, CFG-62, CFG-63, CFG-64, CFG-65, CFG-66, CFG-67 |
| Encryption plugin | ENC-01, ENC-02, ENC-03, ENC-04, ENC-05, ENC-06, ENC-07, ENC-08, ENC-09 |
| Naming cache | NAM-30, NAM-32 |
| Naming selection | NAM-03, NAM-71 |
| Naming redo | NAM-50, NAM-51, NAM-52, NAM-53, NAM-54, NAM-56, NAM-59, NAM-60, NAM-61, NAM-63 |
| Client isolation | ISO-01, ISO-02, ISO-03, ISO-04, ISO-05, ISO-06 |
| Packaging | PKG-03, PKG-05, PKG-06, PKG-08 |
## Existing Test Files

Every file below runs in CI; the CI workflow maps each layer to a job. Files that cannot run
were removed with the reason stated here. Scenario IDs appear in test titles once a file
actually covers them. These are migration regression tests, not proof that every 3.x
scenario is complete. LC-07 remains `Partial`: controlled packed consumers do not cover
all real shutdown paths. The toolchain migration preserves the legacy referenced
heartbeat sleep, including its close race; lifecycle repairs are outside #168.
HTTP-01 remains `Partial` while legacy suites use internal clients or controlled
cluster adapters. MIG-03 remains `Partial` until
compatibility is verified against the released `v2.6.3` baseline.

| File | Gate | Scenarios it helps | Notes |
| --- | --- | --- | --- |
| `test/contract/payload_codec.test.ts` | `test:contract` | WIRE-01 | Moved from `nacos-common`. Fixed vectors only; Java vectors still pending. |
| `test/unit/auth/runtime_auth.test.ts` | `test:unit` | AUTH-02, AUTH-03, AUTH-04, AUTH-08, AUTH-09, AUTH-11, AUTH-12, AUTH-13, AUTH-14, AUTH-16, CON-05, CON-18, WIRE-04 | v3 login with the v1 `users/login` fallback on 404/501 (initial and refresh), per-server iteration, token+ttl parsing, auth-off, rejected and unreachable classification, malformed login bodies raising the internal login-response error, refresh timing with both jitter bounds, the 60s stale-token guard, a no-token refresh stopping the loop, close during login discarding the token and timer, AK/SK fixed vectors including v4, Java-style inline credentials signing both modules, dynamic provider rotation and `Expiration` windows, URL credential caching with the Java-style cache switch and configurable refresh window (a disabled cache refetches on the maintenance tick even outside the window), a token-less reconnect login clearing the old token and its timer while dynamic credentials keep rotating, invalid credential bodies retaining the last usable keys, static credentials staying off the timer, credential-provider failure retaining old keys, and redaction of rotating secrets and STS tokens. |
| `test/unit/auth/startup_ready.test.ts` | `test:unit` | — | Public `NacosConfigClient.ready()` and `NacosNamingClient.ready()` reject a missing or invalid `tokenTtl` login response, while startup connection failures keep their documented behavior. This suite covers startup login-response validation and does not map to a numbered scenario; the TTL semantics are described in the `test/SCENARIOS.md` authentication notes. |
| `test/unit/common/errors.test.ts` | `test:unit` | ERR-07, ERR-08 | Error class hierarchy: `NacosConnectionError`, `NacosValidationError`, and `NacosUnsupportedError` extend `NacosError` and `Error` with stable codes, constructor names, and a preserved `cause`; `NacosTimeoutError` defaults to `REQUEST_TIMEOUT` and accepts a `CONNECTION_LOST` override; `NacosServerError` and `NacosAuthError` preserve `resultCode` and `errorCode`. |
| `test/unit/common/options.test.ts` | `test:unit` | CON-08, BND-02, BND-05, LC-08 | Shared option normalization: endpoint precedence, required address, deprecated aliases, transport defaults, TLS pass-through, and the Java-style credential aliases, canonical precedence, credential cache switch, and refresh window defaults. |
| `test/unit/remote/grpc_client.test.ts` | `test:unit` | CON-01, CON-02, CON-03, CON-04, CON-05, CON-10 | Controlled channel handshake: negotiation wait, SetupAck timeout, setup fields and client version, ConnectReset/ClientDetection ACKs, and auth error mapping. |
| `test/unit/remote/rpc_client_state.test.ts` | `test:unit` | CON-07, CON-09, CON-10, CON-12, CON-16, LC-06, AUTH-04, AUTH-17 | State machine, reconnect backoff, ConnectReset preference, health check, endpoint-removal reconnect, push-handler reinstall, login headers per connection, and the shutdown reason carried into later requests. |
| `test/unit/remote/rpc_client_retry.test.ts` | `test:unit` | AUTH-13, CON-11, CON-14, CON-19, CON-20, CON-21, LC-06, ERR-05, ERR-08 | Bounded retry and final-error classification, 301 server switch, a final 403 preserving its fields, typed business responses that are not retried, and a Config/Naming query retried through the domain proxies after an `ErrorResponse`. Pending unary `request`, `requestWithEpoch`, and `requestOnce` calls reject promptly on close without another attempt or a late success; old transport/epoch responses cannot mark authentication stale or update activity, including a reused transport object and exhausted retry budget. |
| `test/unit/remote/rpc_transport_client.test.ts` | `test:unit` | AUTH-10, AUTH-13, AUTH-17 | Every request carries the login headers of the current connection; a later request uses the refreshed token on the same connection; a typed 401/403 marks the token stale through both `request` and `requestOnce`. |
| `test/unit/remote/server_list.test.ts` | `test:unit` | CON-06, CON-07 | Fixed-list rotation, grpcPortOffset/contextPath normalization, endpoint refresh, failed-refresh retention, and reconnect after the current server is removed. |
| `test/unit/remote/payload_codec.test.ts` | `test:unit` | WIRE-02, WIRE-03 | Strict unknown-type rejection, full runtime registry round-trip, and false/true codec defaults. |
| `test/unit/config/local_cache.test.ts` | `test:unit` | CFG-04, CFG-06, CFG-15, CFG-20, CFG-21, CFG-23 | Legacy `ClientWorker` behavior: failover content served without calling the server (CFG-04), a non-file failover path ignored, server fallback without asserting a snapshot update, the snapshot deleted on a 404 response (CFG-06) and on `remove()`, partial `checkLocalFailover` hot-switch transitions on create/change/delete without asserting the full listener delivery sequences or server recovery expected by CFG-20/CFG-21/CFG-23, failover-mode keys excluded from server probing (CFG-15), all-failover/mixed/no-failover empty-probe delay behavior, a shared get/remove snapshot lock, and `KeyedAsyncQueue` FIFO same-key ordering, parallel different-key tasks, failed-task continuation, and map cleanup. Those queue utility tests do not cover remote add/remove ordering (CFG-53 is covered by `config_pipeline_subscribe.test.ts`). Legacy gRPC deletion push and initial-view cases moved to the pipeline tests. |
| `test/unit/config/public_client.test.ts` | `test:unit` | PKG-01, PKG-02, HTTP-02, AUTH-04, AUTH-06, LC-04, ISO-01, ISO-02, ISO-04, ISO-05, ISO-06 | Public Config wrapper: direct `DataClient` by default, cluster only on explicit `options.cluster` with an address/namespace/username-scoped name, request delegation including `addConfigFilter`, parameter checks, subscriptions, ready failure semantics, a startup auth rejection not masked by a snapshot, offline `ready()` plus `error`, snapshot reads and `localRead` for a new listener, and construction-level client isolation. Does not establish cross-process data separation. |
| `test/unit/config/client_worker_http_errors.test.ts` | `test:unit` | HTTP-02 | Restores legacy HTTP remove/query errors, empty server list, polling error events, sync timeout diagnostics, and synchronous/asynchronous custom decoding without an external ACM endpoint. |
| `test/unit/config/publish_config_cas.test.ts` | `test:unit` | ERR-01, ERR-02, ERR-03, ERR-08, AUTH-05, CON-19 | Server-free; runs on every PR. Covers CAS in both transports, gRPC publish/remove/getConfig error classes with preserved fields, conflict-only `false`, a typed batch-listen rejection, and a CAS retry after an applied write resolving `false`. |
| `test/unit/config/disaster_recovery.test.ts` | `test:unit` | AUTH-06 | Rejected credentials reject instead of serving a snapshot; an unreachable server still falls back to the snapshot. |
| `test/unit/config/snapshot.test.ts` | `test:unit` | CFG-17 | Now runs on every PR. Saving an empty string keeps a zero-byte snapshot file and reads back as `''`; saving `null` removes the snapshot. Batch save, delete, and emitted error behavior remain. |
| `test/unit/config/snapshot_record.test.ts` | `test:unit` | CFG-60, MIG-04 | Snapshot envelope round-trip preserves content and `encryptedDataKey`; plain, empty, and JSON-looking non-envelope content stay raw, and encoding keeps plain or empty content as raw bytes compatible with the 2.6.x file layout. |
| `test/unit/config/filter_chain.test.ts` | `test:unit` | CFG-40, CFG-41, CFG-43, CFG-46 | Ascending filter order with insertion-order ties, duplicate names ignored (including before other field validation), response context copies with mutated content/encryptedDataKey/source, publish hook without source and opaque metadata, error propagation with a non-retryable marker, close once reporting rejected close promises, idempotent close clearing filters and names so closed filters cannot run, filter validation errors, a shared AbortSignal that aborts running filters, and the `NacosErrorCode.LISTENER_BLOCKED` value. |
| `test/unit/config/grpc_config_proxy_records.test.ts` | `test:unit` | CFG-05, CFG-06, CFG-09, CFG-11, CFG-12, CFG-17, CFG-68, ERR-08 | Wire mapping without a server: query records with `encryptedDataKey`/`type`/`md5`, empty content and default tenant, 300 as `null`, 401/403 as `NacosAuthError`, server failures preserving fields; `publishSingle` `additionMap`, optional `casMd5` and CAS conflict `false`; `batchListen` listen flag, contexts, changed configs and typed non-200 errors; push ACK and handler removal on close. |
| `test/unit/config/config_pipeline_read.test.ts` | `test:unit` | LC-06, CFG-02, CFG-04, CFG-05, CFG-06, CFG-07, CFG-08, CFG-09, CFG-10, CFG-13, CFG-17, CFG-19, CFG-30, CFG-34, CFG-43, CFG-44, CFG-60 | Failover precedence and `localRead`, atomic server snapshot save, missing-config deletion, snapshot fallback with error event, auth rejection preserving the snapshot, filter failure without source switch, failover over auth, empty content persistence, content/`encryptedDataKey` snapshot pair, source reporting, transformed content kept out of the snapshot, failed snapshot write keeping the previous complete record, remove/snapshot sequencing regressions, `getConfig`/`remove` rejecting with `NacosConnectionError` after close and in flight without snapshot, proxy, filter or local-read work, shared snapshot-lock serialization of subscription save versus newer `getConfig` save or `remove` deletion, a slow `getConfig` filter not blocking `remove` or snapshot deletion, and unsubscribe/close during a pending snapshot save dropping commit, delivery and listen registration. |
| `test/unit/config/config_pipeline_publish.test.ts` | `test:unit` | LC-06, CFG-42, CFG-68 | `onPublish` transformations and `encryptedDataKey` for `publishSingle` and `publishConfigCas` with unchanged `casMd5`; failing `onPublish` rejects both without a request; unfiltered publish sends content and type unchanged with an empty `encryptedDataKey`; typed server and auth errors; context mutations do not leak into pipeline state; `publishSingle` and `publishConfigCas` reject with `NacosConnectionError` after close and when closed in flight, without proxy calls or filter hooks, and close aborts a pending publish filter. |
| `test/unit/config/config_pipeline_subscribe.test.ts` | `test:unit` | CFG-50, CFG-51, CFG-53, CFG-62, CFG-63, CFG-64, CFG-65, CFG-66, CFG-67 | First-delivery seeding from failover, snapshot, missing config, auth rejection and empty content; failover over 403; new listener receives the current record without a new read; add-listen and un-listen ordering through the shared serialized listen queue; subscribe after close creates no request, listener, callback or timer; unsubscribe before seeding drops the query result. |
| `test/unit/config/config_pipeline_delivery.test.ts` | `test:unit` | CFG-25, CFG-26, CFG-27, CFG-29, CFG-30, CFG-31, CFG-32, CFG-35, CFG-36, CFG-37, CFG-38, CFG-44, CFG-45, CFG-47, CFG-48, CFG-49, CFG-52, CFG-54, CFG-55, CFG-56, CFG-57, CFG-58, CFG-59, CFG-61 | Per-listener retry and backoff from 1s to 60s with reset on a new version, synchronous throw and async rejection, filter failures including non-retryable and async per-source failures, transformed content kept out of entry and snapshot, confirmed deletion delivering `null` without running filters while empty content still runs them, stub filter pass-through of records with and without `encryptedDataKey` across server, snapshot and failover sources, listener removal and close cleanup, busy-listener coalescing to the latest version, one `NACOS_LISTENER_BLOCKED` error after 60s with later settlement recorded, resubscribe isolation, and reentrant callback guards where an earlier due listener unsubscribing a later one or closing the pipeline prevents the later callback for both value and deletion delivery. |
| `test/unit/config/config_pipeline_sync.test.ts` | `test:unit` | CFG-11, CFG-12, CFG-13, CFG-14, CFG-15, CFG-16, CFG-17, CFG-18, CFG-20, CFG-21, CFG-22, CFG-23, CFG-24, CFG-28, CFG-33, CFG-39, CFG-53, CFG-55, CFG-63, CFG-64 | Push handling and tenant normalization, `changedConfigs` queries, overlapping query ordering including a pending older snapshot write superseded by a newer failing query, 5s periodic check and 180s full sync, full-sync listen failure marking consistent entries inconsistent for the periodic retry, failover filtering and transitions with overlapping periodic checks committing one transition once, listen md5 for empty/missing/failover, empty-vs-missing transitions, failover during a pending filter, listener retry with failover, disconnect/reconnect consistency reconciliation, serialized full-sync batch listen versus un-listen for success and failure and stale-epoch response discard, snapshot-seed recovery on reconnect, direct query of unknown entries, close cleanup and batch-listen reconciliation. |
| `test/unit/config/public_config_pipeline.test.ts` | `test:unit` | LC-06, CFG-04, CFG-11, CFG-41, CFG-46, HTTP-03 | Public `NacosConfigClient` over a mocked connection: forwards `localRead` `{dataId, group, namespace, source:'failover'}` for failover, delivers server pushes through the pipeline to subscribers, applies `addConfigFilter` to gRPC publish and get while ignoring duplicate names, rejects `addConfigFilter` on HTTP with `NacosUnsupportedError`, closes filters once and aborts a running filter signal on close while rejecting the pending `getConfig` with `NacosConnectionError`, ignores subscribe after close, exports `ConfigFilter`/`ConfigFilterContext` types and `NacosErrorCode.LISTENER_BLOCKED`. |
| `test/unit/config/utils.test.ts` | `test:unit` | - | Unchanged behavior. |
| `test/unit/naming/client_http_server_addr.test.ts` | `test:unit` | CON-08 | Public HTTP naming with only `serverAddr`, only the deprecated `serverList`, both names, and endpoint precedence; asserts the destination server, not just the normalizer. |
| `test/unit/naming/client_grpc_controlled.test.ts` | `test:unit` | AUTH-13, LC-05, NAM-01, NAM-02, NAM-10, NAM-11, NAM-15, NAM-21, NAM-22, NAM-42, NAM-45, NAM-50, NAM-54, NAM-55, NAM-62, NAM-66, NAM-70 | Public client over a controlled in-process gRPC transport: default parameters, cold and warm subscriptions, clusters, push, group identity, a cold discovery 403 reaching the public getters, a cold subscription failure forwarded to the public `error` event and then recovered by the background retry without a second subscribe, an in-flight cold fetch dropped after close (no delivery, cache entry, listener, or query), discovery sharing its subscription with a listener, last-listener unsubscribe with a retained cache, discovery restoring the subscription, public registration calls converging to a complete server set with explicit queued cancellation, public outage removal and timer-driven reconnect redo restoring only remaining instances with listener updates and recovery events, discovery during pending unsubscribe success/failure restoring later push delivery without reviving removed listeners, and unchanged close delegation. Does not establish full LC-07 cleanup. |
| `test/unit/naming/host_reactor_grpc_errors.test.ts` | `test:unit` | NAM-04, NAM-05, NAM-06, NAM-30, NAM-31, NAM-32, NAM-42, NAM-65 | Cold discovery propagates the failure with nothing cached, three concurrent cold readers share one query and all reject with it, a cached view survives while disconnected, a missing `hosts` is ignored, an empty view is cached and delivered once, listener cluster filters are applied locally, `subscribe: false` queries without caching or subscribing, and gRPC starts no polling. |
| `test/unit/naming/instance_lifecycle.test.ts` | `test:unit` | NAM-10, NAM-11, NAM-12, NAM-13, NAM-14, NAM-15, NAM-18, NAM-19, NAM-25, NAM-26, NAM-27, NAM-28, NAM-33, NAM-51, NAM-58, NAM-59, NAM-60, NAM-61, NAM-72, MIG-07 | Desired-set registration and removal: single vs complete-set batch request types with sticky automatic batching through shrink and reconnect, concurrent serialization, both completion orders, failure keeps the latest intent, successful removal retries, a disconnected removal is not re-registered, a batch member returns after reconnect, re-registration during a pending removal, argument validation before intent/request, a late old-epoch success, explicit cancellation surviving superseded registration and queued redo after an unknown result, current-epoch confirmation independent of intent revision, an empty publication preserving a newer registration, single publication confirming prior removals, and close without deregistration. |
| `test/unit/naming/persistent_route.test.ts` | `test:unit` | LC-06, NAM-16, NAM-17, NAM-23, NAM-24, NAM-29, NAM-56 | Persistent registration and deregistration use `PersistentInstanceRequest` when the wire ability `supportPersistentInstanceByGrpc` is supported and HTTP when it is absent or false; the HTTP proxy and its timer are created only on first fallback; no redo record is created and reconnect does not replay persistent state; the delegate sends one transport request per logical call and a thrown failure rejects without a background retry (the runtime retry budget is CON-14, covered by `rpc_client_retry`). After `close()`, persistent writes reject before route selection with either an existing HTTP proxy or one never created; ephemeral writes, batch writes, discovery reads, and subscription requests reject; no HTTP/gRPC request, proxy creation, record, listener, or redo timer is created. |
| `test/unit/naming/public_close.test.ts` | `test:unit` | LC-06 | Public `NacosNamingClient` over the controlled gRPC channel with a fake HTTP client: after `await close()` with an existing HTTP proxy and with one never created, persistent and ephemeral register/deregister, both batch APIs, `getAllInstances` (cached and direct), and `subscribe` reject or have no effect; HTTP/gRPC/server request counts do not increase, no new connection or HTTP proxy is created, no instance/subscription/listener records or timers are created, and no connection listeners are added. With cleanup held open to expose the shutdown gap, persistent gRPC register/deregister retries after an injected protocol failure reject without a second channel attempt and leave server state verified by a second client unchanged; warmed HTTP fallback pending first sends and next-server retries block after credential resolution failure or HTTP 500 when close starts immediately before or after credentials resolve, with zero additional POST/DELETE calls. In-flight HTTP credential resolution and failed server/domain attempts cannot issue a POST or retry after close. The HTTP endpoint refresh timer is owned, unrefed, and cancelled on close; a late startup endpoint response changes no state or timer. Open-proxy next-server retries remain covered. Unit-only; does not establish full LC-07 cleanup. |
| `test/unit/naming/redo_service.test.ts` | `test:unit` | NAM-50, NAM-52, NAM-53, NAM-54, NAM-55, NAM-57 | The 3s default interval, no work while disconnected with a later tick, one failure followed by success with the timer kept, `redoPending` once per outage and `redoRestored` after the last recovery, close stopping late callbacks and late failures, an action recomputed after waiting behind a foreground task, and instance plus subscription restoration driven by the real connection events and timer without a manual tick. |
| `test/unit/naming/subscription_lifecycle.test.ts` | `test:unit` | NAM-30, NAM-40, NAM-41, NAM-43, NAM-45, NAM-46, NAM-62, NAM-63, NAM-64, NAM-70 | One server subscription shared by listeners, one unsubscribe for the last listener with the cache retained, per-listener cluster filtering, no delivery after unsubscribe or close, a failed subscribe reaching `error` and redo, a failed background redo reporting one `error` event and recovering next pass, discovery restoring a subscription, cached-vs-cold resubscription failure, generation-guarded resubscribe where a late successful or failed old removal cannot clear the newer intent, an in-flight subscribe followed by unsubscribe and an immediate resubscribe sending a fresh subscribe without waiting for redo, cancellation before dispatch and same-turn subscribe-unsubscribe-subscribe where the replacement listener receives only its own view, in-flight subscribe cancellation whose failed removal stays recorded through two failed redo passes and is removed once on success without reviving the listener, redo cleanup retaining the queue during cold subscribe cancellation, discovery renewing intent behind failed unsubscribe, obsolete records sending no unsubscribe, callback and listener-less removals scoped by cluster, close during dispatch, and no background error after close. Cold subscribe responses with absent, null, or non-array `hosts` reject discovery without caching and are refetched by the next discovery or redo; a warm cache survives an unusable response; explicit `hosts: []` establishes a usable empty view. A live confirmed subscription survives failed removal, failed renewal, and failed final cleanup so redo retries the remote removal; an unconfirmed replacement generation still redoes subscribe with a warm cache and retained confirmation. |
| `test/unit/naming/push_ack.test.ts` | `test:unit` | NAM-30, NAM-44, NAM-66, NAM-67, NAM-68, NAM-69 | Push ACK type/request ID/result, cache update before notification, a listener that throws, rejects, or returns a pending Promise without blocking the ACK, duplicate views, stale subscriptions, post-unsubscribe pushes, raw decoded push and resubscribe views with missing/null/non-array `hosts` preserving the cache, explicit empty hosts clearing and notifying, and a malformed view returning `ErrorResponse` with a background error. This suite calls the decoded push handler directly; outbound stream writes are covered by `public_grpc_stream.test.ts`. |
| `test/unit/naming/public_grpc_stream.test.ts` | `test:unit` | NAM-30, NAM-44, NAM-62, NAM-66, NAM-67, NAM-68, NAM-69, NAM-70 | Public client over real `RpcClient`/`GrpcClient` with a controlled channel and stream: captures actual outbound ACK writes for a listener returning a pending Promise, throwing, rejecting, duplicate pushes, post-unsubscribe pushes, and malformed pushes; verifies request ID, type, result, and write count without direct-handler bypass. A controlled reset and resubscription verify delayed frames on the old stream are ignored (cache and listener untouched) both before and after new confirmation; while the originating old stream remains writable it receives exactly one correct successful `NotifySubscriberResponse` per delayed frame, the new stream and any newer old-client stream receive none, and once the old stream is no longer writable no ACK is written anywhere; later new-stream pushes still update and ACK. A cold subscribe response without usable `hosts` rejects public discovery and recovers on the next call. Controlled unsubscribe promises and a callback dispatch barrier cover discovery started before and after unsubscribe success or failure, asserting the final cache, renewed subscription, and silent removed listener. Direct public queries reject missing serviceInfo and absent/null/non-array hosts through the real payload codec without changing cache or subscriptions; explicit empty hosts succeeds and preserves a warm subscription. Unit-only; does not establish a new integration run. |
| `test/unit/naming/connection_identity.test.ts` | `test:unit` | CON-11, NAM-25, NAM-26, NAM-51, NAM-61 | Public client over controlled connections exercises real 301 retry onto a new connection: cold discovery, single registration, and batch registration confirm with the serving connection's epoch and retain cache/registration; a failed removal after a retried registration keeps the confirmed record and redo sends the remote removal instead of dropping it; a genuinely late successful registration or discovery response from the old connection is ignored, leaving no cache/confirmation, and redo recovers on the new connection. A delayed old-connection 301 cannot close the healthy replacement, increase disconnects, or create another connection. |
| `test/unit/naming/public_api_validation.test.ts` | `test:unit` | NAM-59, BND-03, BND-04, HTTP-03 | Public argument validation rejects missing service/ip/port and persistent batch members before any request or record, and the HTTP client rejects both batch APIs with `NacosUnsupportedError`. |
| `test/contract/naming_payloads.test.ts` | `test:contract` | WIRE-03, NAM-30, NAM-66, NAM-69 | Fixed `InstanceRequest`, `BatchInstanceRequest`, `PersistentInstanceRequest`, and `SubscribeServiceRequest` vectors; `PayloadCodec.encode` keeps `instances: []` on an empty batch instead of letting ts-proto drop the field; `NotifySubscriberResponse` carries the request ID and result; raw push, subscribe, and direct query response decoding preserves missing/null/non-array hosts without changing valid arrays or Config defaults; an undecodable push returns `ErrorResponse`. |
| `test/unit/naming/beat_reactor.test.ts` | `test:unit` | HTTP-01 | Controlled promises and a fake clock verify unchanged legacy heartbeat sleep in both beat/close orders. Referenced timers remain until the interval elapses; this is not LC-07 completion. |
| `test/unit/naming/host_reactor_http.test.ts` | `test:unit` | HTTP-01 | Restores null-host cache protection, same-address property changes, concurrent cold-cache requests, a cold failure reported through `error` with an empty view, and refresh query errors. Does not establish gRPC subscription/redo parity. |
| `test/unit/package/format.test.ts` | `test:unit` | PKG-04 | Executes the actual incremental format CLI with formatted/unformatted new-file probes and a staged/unstaged cancellation fixture; unrelated legacy files remain outside its changed-file set. |
| `test/unit/package/release_policy.test.ts` | `test:unit` | PKG-04, PKG-07 | Independent strict typecheck accepts valid fixtures and rejects assignment errors, implicit parameters, and unchecked nullable values in source, unit, contract and both integration suites. Offline release policy: public access, version/tag/channel consistency, beta on next without bridges, and matching rc/stable bridge versions; the actual legacy tag script assigns only `v2` after preflighting the three previously published legacy packages, without requiring `nacos-common` or matching versions. External npm commands are replaced in tests; no registry writes. |
| `test/unit/naming/grpc_proxy.test.ts` | `test:unit` | AUTH-13, AUTH-17, ERR-08 | Every naming operation rejects a typed non-200 response: 401/403 becomes `NacosAuthError`, other codes `NacosServerError`, with `resultCode`/`errorCode` preserved; `resultCode: 200` keeps the existing return values. Batch and persistent operations are asserted through the same mapping, and no registration or subscription is replayed on reconnect. |
| `test/unit/naming/grpc_default_parameters.test.ts` | `test:unit` | NAM-01, NAM-02 | Grouped-name normalization without a server. |
| `test/unit/naming/instance.test.ts` | `test:unit` | - | Model behavior. |
| `test/unit/naming/select_one_healthy_instance.test.ts` | `test:unit` | NAM-03 | Now runs on every PR and closes every client it creates. |
| `test/unit/naming/service_info.test.ts` | `test:unit` | - | Model behavior. |
| `test/unit/naming/util.test.ts` | `test:unit` | - | Helpers. |
| `test/integration/grpc/grpc_config_proxy.test.ts` | `test:integration:grpc` | LC-02, CFG-01, CFG-02, CFG-11, AUTH-01 | Internal-transport regression against a real 3.x server, now on the `RpcClient` runtime. The public handshake/publish/read paths are covered by `config_handshake.test.ts`; subscribe/push remains here. |
| `test/integration/grpc/grpc_proxy.test.ts` | `test:integration:grpc` | LC-02 | Internal-transport regression against a real 3.x server, now on the `RpcClient` runtime. Proxy-level register/query/push remains here; push callbacks receive decoded views and the test requires a later changed push instead of passing with no push. |
| `test/integration/grpc/naming_client_grpc.test.ts` | `test:integration:grpc` | NAM-01, NAM-02, NAM-03 | Public naming client against a real 3.x server. Reads `NACOS_HOST`/`NACOS_PORT` and credentials from the environment. |
| `test/integration/grpc/naming_lifecycle.test.ts` | `test:integration:grpc` | NAM-10, NAM-11, NAM-13, NAM-14, NAM-16, NAM-20, NAM-22, NAM-23, NAM-66, MIG-07 | Revalidated the repaired revision against isolated Nacos 3.2 and the verified official Nacos 3.3.0 archive on 2026-12-14 (4 passing on each; 10 each with the proxy and public Naming suites): explicit empty batch clears the service, batch deregistration removes all, accumulating single registrations and removal, persistent server state with `ephemeral=false` and owner-close survival, missing-instance and ephemeral removal, and later changed push followed by unsubscribe. Separate 3.2 and 3.3 restarts verify offline removal, direct server state, original-listener recovery, and a later changed push. The passing 3.3 probe keeps auth enabled and disables the user cache with `nacos.plugin.auth.nacos.caching.enabled=false`; the archive's default-cache restart still fails on early login HTTP 403 terminating auth recovery. Restart probes remain manual, not CI coverage. |
| `test/integration/grpc/config_handshake.test.ts` | `test:integration:grpc` | LC-02, CFG-01, CFG-02, CFG-03, ERR-03, AUTH-04 | Public config client: v1 login, publish/read, remove/read `null`, idempotent removal of a missing config, a stale and a current CAS md5, and wrong-password ready rejection against a real 3.x server. |
| `test/integration/grpc/config_pipeline.test.ts` | `test:integration:grpc` | CFG-02, CFG-07, CFG-11, CFG-68 | Public `NacosConfigClient` against a real 3.x server: `onPublish` transforms publish and CAS and a failing filter sends none; initial delivery, cross-client update push and deletion `null`; blank content rejected and missing/removed config reads `null`; an offline client serves a cached snapshot and emits `localRead` with source `snapshot`. |
| `test/integration/grpc/auth_identities.test.ts` | `test:integration:grpc` | AUTH-05, AUTH-06, AUTH-07 | The official 3.3.0 archive defaults its user cache to true: the standard suite has 28 passing and two new-user login failures, while a temporary readiness launcher or explicitly disabled cache yields 30; these are not unchanged-CI validation. The official Docker v3.3.0 template defaults `NACOS_AUTH_CACHE_ENABLE` to false without a CI override. Its released digest matches registry metadata and GitHub CI run 49205998652, where original PR head 99545e8 has 29 passing and one decoded-push JSON.parse failure; AUTH-06/07 pass. The repaired revision ran the unchanged full gRPC suite against that official image with the original CI environment on 2026-12-14: 30 passing, 0 failing, including AUTH-06/07, under Linux x64 Node 22.23.5 with amd64 emulation; the bootstrap admin-password request was re-issued once because the console became ready later than the CI wait window. No SDK auth behavior, CI cache option, or server configuration was changed. Throwaway users, roles, and permissions are removed best-effort. |
| `test/integration/grpc/isolation.test.ts` | `test:integration:grpc` | ISO-05 | Closing an unreachable neighbour client leaves a live public config client working. |
| `test/integration/grpc/isolation_data.test.ts` | `test:integration:grpc` | ISO-01, ISO-03, ISO-04, ISO-05 | Public config and naming clients with different namespaces: same-named config/naming data and push notifications do not cross in one process, and two independent processes see only their own values. |
| `test/support/isolation_worker.js` | `test:integration:grpc` | ISO-03 | Child process for the cross-process isolation case; started by `isolation_data.test.ts`. |
| `test/integration/grpc/tls.test.ts` | `test:integration:grpc` | CON-18 | In-process `@grpc/grpc-js` TLS server: trusted and untrusted CA, hostname mismatch, valid/missing/wrong client certificates, error mapping, and cleanup. |
| `test/integration/http/client_worker.test.ts` | `test:integration:http` | HTTP-02 | Runs against Nacos 2.5.5, which still serves the v1 HTTP API. |
| `test/integration/http/config_client.test.ts` | `test:integration:http` | HTTP-01, HTTP-02 | 2.6.x config behavior over HTTP, including removal reaching the listener as `null`. |
| `test/integration/http/naming_client.test.ts` | `test:integration:http` | HTTP-01 | Public HTTP naming: cold subscription verifies later nonempty 2-to-1 callback payloads and instance identities independently of query results. Last-instance removal is verified through the server because the legacy cache retains its last non-empty view. |
| `test/integration/http/public_config_client.test.ts` | `test:integration:http` | HTTP-01, HTTP-02 | Actual public wrapper with an in-process cluster adapter and real HTTP worker: publish/query, CAS, change callbacks, removal and close against Nacos 2.5.5. Does not prove default-cluster isolation or gRPC lifecycle parity. |
| `test/integration/http/proxy.test.ts` | `test:integration:http` | HTTP-01 | HTTP naming proxy. |
| `test/integration/http/publish_config_cas.integration.test.ts` | `test:integration:http` | ERR-03 | Runs against Nacos 2.5.5. |
| `test/integration/http/push_receiver.test.ts` | `test:integration:http` | HTTP-01 | HTTP push receiver. |
| `test/integration/http/server_list_mgr.test.ts` | `test:integration:http` | HTTP-02 | Endpoint-based server list refresh. The address server is a local stub, so the file has no external dependency. |
| `test/package/verify.js` | `test:package` | PKG-01 to PKG-07 | Clean installation of four actual tarballs; CJS and ESM through all six entries; explicit runtime public export lists and strict consumer types with `skipLibCheck=false` under node/node16 resolution, including negative arguments/options/listeners/internal imports through new and bridge entries; bridge/model identity, actual public Config delegation and bounded natural exit over controlled workers; blocked internal paths and missing codec. `PKG_OLD_NODE=1` verifies client-specific rejection on Node 16.20.2 with compatible npm 8.19.4. Does not complete real gRPC LC-07. |

The migration accounts for 23 formal package test files at its base: 17 moves,
four rewritten replacements and two removals with reasons. All 68 current formal
suite files are collected by CI. The three formerly skipped HTTP Config cases
now assert unchanged legacy stub results: batch retrieval/query return `null`,
aggregate publish returns `true`, and aggregate remove returns `null`. Their old
array and real aggregate-write expectations were removed because the existing
worker methods do not implement those operations. No runtime implementation or
full legacy API coverage is claimed.

Removed:

| File | Reason |
| --- | --- |
| `test-issue-68.ts` | Standalone diagnostic with a commented-out invocation and no assertions. Its no-options, unit-only, type-only and combined publish option calls are covered by the strict installed-consumer compilation in `test/package/verify.js`; the unexecuted script is removed rather than claimed as running. |
| `packages/nacos-config/test/index.test.ts` | The external ACM fixture depended on unavailable credentials and was removed. Valid public-wrapper behavior is now exercised by `test/unit/config/public_client.test.ts` and the installed-tarball consumer in `test/package/verify.js`; internal DataClient/proxy tests alone are not a replacement. |
| `packages/nacos-naming/test/naming/host_reactor.test.ts` | Replaced by server-free `test/unit/naming/host_reactor_http.test.ts` for its valid internal cache/concurrency/error assertions, plus existing public-client tests. Its empty-host cache-replacement expectation was not retained because the legacy HTTP client preserves the last non-empty list. |