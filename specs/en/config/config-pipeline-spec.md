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

# Nacos Node.js SDK Config Pipeline Spec

This document defines how the Node.js SDK 3.x moves config from the server to the
application. It is the contract for the Config refactor in
[#162](https://github.com/nacos-group/nacos-sdk-nodejs/issues/162) and for KMS
support in [#157](https://github.com/nacos-group/nacos-sdk-nodejs/pull/157).

Shared semantics come from these specs, which this document does not repeat:

- [Client Local Cache And Redo Spec](https://github.com/alibaba/nacos/blob/3.3.0/specs/en/client/client-local-cache-redo-spec.md)
- [Config Listener And Watch Spec](https://github.com/alibaba/nacos/blob/3.3.0/specs/en/config/config-listener-watch-spec.md)
- [Runtime Push And Reconnect Spec](https://github.com/alibaba/nacos/blob/3.3.0/specs/en/client/runtime-push-reconnect-spec.md)

The reference implementation is Java `ClientWorker`, `CacheData`, and
`ConfigFilterChainManager`.

## 1. Scope

This spec covers exact config reads and listeners on the gRPC transport. It does
not cover fuzzy watch, or KMS internals such as key caching and credentials.

## 2. Pipeline Boundaries

```text
Server ──> Fetch ──> Cache ──> Transform ──> Deliver ──> Application
Failover file ─────────┘
```

| Stage | Owns | Must not |
| --- | --- | --- |
| Fetch | Server queries, change pushes, listen requests, and probes. | Run filters, or call listeners. |
| Cache | The current raw record per key, its source, and the snapshot and failover files. | Hold transformed content. |
| Transform | Running the filter chain on a raw record. | Change cache state, or decide what to retry. |
| Deliver | Per-listener progress, retries, failed-callback retry payloads, and callbacks. | Query the server, change the raw record, or persist transformed content. |

Two rules hold across the stages:

- **Everything before Transform uses raw content.** Raw content is what the server stores,
  with its `encryptedDataKey` if there is one. Listen md5 values, snapshot files, and change
  detection all use raw content.
- **Transformed content is not cached or persisted.** It exists only while one read or
  one delivery attempt runs. It is not written to disk, stored in the raw record, or
  exposed by snapshots or failover files. A listener whose callback fails for the current
  `version` retains the transformed value only as delivery retry state until that callback
  succeeds, the listener is removed, the `version` changes, or the client closes. Retrying
  that callback reuses the retained value without running filters again; a listener that
  has not received the current version still goes through a new attempt.

## 3. State Per Key

One `CacheEntry` exists per subscribed `dataId`, `group`, and namespace. Its object
identity is the subscription lifetime: removing the last listener discards the
entry, and a later subscribe creates a new one.

Three kinds of state stay separate, because they answer different questions.

| State | Fields | Question it answers |
| --- | --- | --- |
| Effective record | `content`, `encryptedDataKey`, `md5`, `type`, `source` | What should the application see now? |
| Server sync | `consistentWithServer` | Do we still need to check the server? |
| Delivery progress | One `deliveredMd5` per listener | Has this listener seen the effective record? |

`source` is `server`, `snapshot`, or `failover`.

`content` is `null` when the server confirmed that the config is missing. An empty string is
valid content, and it is not the same as `null`. The md5 of `null` is the empty string, as in
`CacheData#getMd5String`. Before the first commit the record is unknown, and has no `md5`.

Every commit to the effective record increments the entry's `version`. `version` is
not a delivery marker. It only lets asynchronous work detect that it is out of date.

### 3.1 Delivery Rule

A listener is **due** when the effective record is known and the listener's `deliveredMd5`
differs from the effective `md5`.

This is the `CacheData#checkListenerMd5` rule, and it is the only check that
decides whether to call a listener. Every path that changes the effective record
uses it: server updates, failover entry, change, and exit, and retries. No path
calls a listener directly.

This rule gives the correct result for `S -> F -> S` with unchanged server content.
After `F` is delivered, `deliveredMd5` identifies `F`, so a return to `S` is due.

An md5 delivered earlier is never proof of what the application currently holds.
Only the per-listener value is.

## 4. Read Path

`getConfig` follows the order in
[Config Local Recovery](https://github.com/alibaba/nacos/blob/3.3.0/specs/en/client/client-local-cache-redo-spec.md#2-config-local-recovery):

1. If a failover file exists, use it, and emit `localRead`.
2. Otherwise query the server. A successful response updates the snapshot, including when
   the content is empty. A confirmed missing config removes the snapshot and resolves to
   `null`. A response served by a connection epoch that is no longer current is not a
   successful query: it does not update the snapshot and falls back to the snapshot or
   rejects like a query failure. The epoch and open state are checked again after the
   snapshot disk I/O; if either was lost, the previous raw content and sidecar pair is
   restored and the stale result is rejected like a query failure, whether the invalidation
   happened before or after the disk mutation.
3. If the query fails, use the snapshot, and emit `localRead`.

The selected record then goes through Transform before it is returned. If a filter
fails, `getConfig` rejects. It does not try the next source.

| Query failure | Result |
| --- | --- |
| `NacosAuthError` | Rejects. The snapshot is not used, so an old value cannot hide a rejection. |
| Any other failure, snapshot present | Resolves with the snapshot. |
| Any other failure, no snapshot | Rejects with the query failure. |

A failover file is a separate path that never reaches the query. A user who maintains one
still gets it when authorization would be rejected.

Differences from Java:

- Java skips the snapshot only for 403. Node.js also skips it for 401, because stale
  config must not hide wrong credentials.
- Java resolves `null` when the query fails and no snapshot exists. Node.js rejects,
  because `null` means the server confirmed the config is missing.

## 5. Snapshot And Failover

- Only a successful server query writes a snapshot. Failover content never does.
- A snapshot record is the raw content and its optional `encryptedDataKey`, as received.
  The raw content file at `<cacheDir>/snapshot/<key>` stays raw so 2.6.x files remain
  readable. The paired metadata lives in a separate sidecar at
  `<cacheDir>/encrypted-data-key/snapshot/<key>`, with its own format marker. A reader
  prefers a valid sidecar and otherwise reads the raw file as content without a data key.
  Raw config content, including JSON that happens to look like snapshot metadata, is never
  parsed as metadata.
- Empty content is a valid snapshot, and survives an outage and a restart. Only a confirmed
  missing config removes both snapshot files, as in `LocalConfigInfoProcessor#saveSnapshot`.
  A direct raw save clears any stale sidecar so an old data key cannot pair with new content.
- A reader must never pair content with the `encryptedDataKey` of another version.
  The sidecar is written atomically and is authoritative for the pair. If an update fails
  partway, the previous raw and sidecar files are restored and stay usable; if a direct raw
  save cannot clear the old sidecar, the previous raw content is restored as well.
- A failed snapshot write or sidecar read goes to the `error` event. It does not fail the read.
- A query result can lose ownership while its snapshot save or deletion is in flight, for
  example to a newer query, a disconnect, or `close()`. The previous raw and sidecar pair is
  captured before the mutation and restored before the result is dropped, so a stale query
  never leaves a changed snapshot behind.
- Failover content is read as a paired record too: the content file at
  `<cacheDir>/failover/<key>`, and an optional raw `encryptedDataKey` file at
  `<cacheDir>/encrypted-data-key/failover/<key>`, mirroring Java's failover data key
  file. A missing key file means the record has no data key. Surrounding key whitespace
  follows Java `Character.isWhitespace` semantics, so non-breaking spaces and a BOM are
  key content rather than blank. The failover change token is derived from the actual
  content and the trimmed optional data key, including key-file presence, not from
  timestamps or mtimes. Adding, changing, removing, or fixing the key file is therefore a
  failover change even when content and mtimes are unchanged.
- A failover pair is read twice per attempt, with an optional generation manifest read
  before and after. When content is absent and no manifest exists, the reader returns
  `null` without reading a stale key file. The reader retries a bounded number of times
  and accepts only a stable pair whose manifest, if present, is unchanged and matches the
  content and key hashes. While a manifest is present, absent content, a content or key
  change between reads, a changed manifest, or a manifest hash mismatch is retried and
  never treated as an absent failover; if the pair does not stabilize, the read throws
  `FailoverReadError` and returns no mixed version.
- A non-`ENOENT` failover read error is retried and, if persistent, throws
  `FailoverReadError` instead of treating the key as absent. An absent content file
  (`ENOENT` or a non-file path) still returns `null` unless a manifest is present.
  `getConfig` rejects on a failover read error and does not fall back to snapshot or
  server. For a subscription, a failover read error reports the error for that entry,
  preserves its delivered state, and fences it from server and snapshot fallback,
  direct queries, listens, and pushes until a later stable read resolves to a record or
  confirms absence. Entering that pending state suspends new deliveries, cancels the
  retry timer, and aborts and invalidates any in-flight filter attempt while each
  listener keeps its successful progress. When the same failover version becomes
  readable again without a new failover push, any outstanding delivery is resumed. A
  periodic check and a reconnect retry the pending read; a full-sync check leaves the
  entry unchanged while the read is pending; unsubscribing or closing while waiting
  stops delivery and clears timers; other entries continue to sync normally.
- For strict pairing across two independent writes, a coordinated writer may publish an
  optional generation manifest at `<cacheDir>/failover-generation/<key>`. The manifest is
  a JSON object with marker `__nacos_failover_generation_v1__: 1`, `contentHash` (SHA-256
  of the raw content UTF-8), and `encryptedDataKeyHash` (SHA-256 of the trimmed key UTF-8
  or `null` when absent or blank). The writer writes both files in either order and
  atomically replaces the manifest last. While the manifest is present, a paused partial
  update or a mismatched pair is rejected or retried until the files and manifest agree.
  The legacy two-file layout without a manifest remains compatible: a double read catches
  updates that complete during the read, but cannot strictly fence a paused uncoordinated
  writer that leaves a stable mixed pair between writes.
- The file layout stays compatible with 2.6.x, so existing snapshot and failover files
  remain valid. 2.6.x wrote an empty file for a missing config, so such a file reads as
  empty content until the next successful query.

## 6. Server Sync

Sync restores read intent. It does not redo writes. The connection layer signals
connect and disconnect, as defined by the Node.js Runtime Spec. This section
defines what Config does with those signals.

| Trigger | Action |
| --- | --- |
| Disconnect | Mark every entry not consistent with the server, clear its listen md5, and invalidate in-flight listen and query results from the old connection. |
| Connect | Retry pending failover reads first. Query entries whose effective record is unknown or whose failover recovery is pending directly. Send a batch listen for the other entries not using failover or fenced by a pending failover read, with their current `md5`, unless the transport is disconnected. |
| Connect or periodic check, effective record unknown or failover recovery pending | Query the entry directly, unless a pending failover read fences the entry. A listen cannot reveal the value when the entry has no `md5` to compare, and failover recovery needs a direct server result. |
| Periodic check, every 5 seconds | Check failover files. A failover read failure reports the error for that entry, preserves its delivered state, and fences it from server fallback and sync; the next check retries the read until it resolves to a record or absence. Query other entries with unknown records or pending failover recovery directly; send a batch listen for the other entries that are not consistent. |
| Full sync, every 3 minutes | Leave entries fenced by a pending failover read unchanged. Query other entries with unknown records or pending failover recovery directly; send a batch listen for the other entries not using failover. |
| `ConfigChangeNotifyRequest` | Ignore a push from an old connection epoch or after `close()`; it has no pipeline effect and is not forwarded as a public `configChanged` event. Otherwise mark the entry not consistent and query it. A push carries identity, not content. |
| `changedConfigs` in a listen response | Query each changed entry whose listen response is still current. |
| Listen request fails | Leave entries not consistent when the failure is still current. The periodic check retries. |

Entries using failover are never probed, and pushes for them are ignored.

**Push acknowledgement.** Every `ConfigChangeNotifyRequest` receives an acknowledgement
that echoes its `requestId`, including pushes ignored as stale or after `close()`, and
handlers captured before `close()`. Observer failures on the public `configChanged` path
are reported through the `error` event and never suppress the acknowledgement. The
response travels only on the stream that originated the push while that stream is still
writable; it is never redirected to a replacement connection or written to a closed
stream.

The intervals match Java, where the 3-minute value is `ALL_SYNC_INTERNAL`. All
timers are unreferenced.

**Commit rule for queries.** Queries for one key may overlap. A query result commits
only if it is the newest query started for that entry, the entry is still active, the
entry is not using failover, and the connection epoch that served the response is still
current. Any other result is dropped. A query failure, snapshot fallback, and its `error`
report use the same guards, so a response or failure from before a disconnect cannot change
state or report after the reconnect. The newest successful query increments the entry's
sync generation.

**Snapshot commit rule.** The commit guard applies to the snapshot disk mutation as well
as the memory commit. Before saving or deleting a snapshot for a server record, the query
captures the previous snapshot pair and rechecks that it still owns the entry, is not using
failover, and has a current connection epoch. It rechecks again after the disk I/O; if
ownership was lost, it restores the previous pair and drops the result. Memory commits only
while the same checks still hold, and roll back an already-written snapshot pair when they
do not.

**Listen freshness rule.** A listen response or failure applies only if it belongs to the
newest listen attempt for the entry's current record and sync generation and the serving
connection epoch is still current. A newer query, push, query failure, record commit, or
disconnect invalidates earlier listens. A stale listen response cannot restore consistency,
clear the listen md5, or start a query.

A query failure leaves the effective record unchanged and the entry not consistent.
It goes to the `error` event.

A confirmed missing config commits an effective record with `content: null`. It also
removes the snapshot.

## 7. Failover Transitions

| Event | Effect on the effective record |
| --- | --- |
| Failover file appears | `source` becomes `failover`, with the file content and `md5`. |
| Failover file changes | Same, with the new content and `md5`. |
| Failover file disappears | Leaves the failover content in place, marks the entry not using failover, marks failover recovery pending, and queries the server directly. |

Following `ClientWorker#checkLocalConfig`, the entry keeps the failover `md5` until
the server query commits. Listeners are not told anything in between, and the
failover content stays effective if the server is down. Once the query commits, the
Delivery Rule restores the server value. If the query fails, sync retries.

Recovery stays pending until a direct server query succeeds or confirms absence. While
recovery is pending, listen responses and unchanged `changedConfigs` results cannot mark
the entry consistent, clear the pending state, or skip direct recovery, even when the
reported content md5 matches. Reconnect, periodic checks, and full sync keep issuing direct
queries until one commits. A successful query updates the source and paired snapshot, then
delivers through the Delivery Rule; a confirmed absence commits the deletion, removes the
snapshot, and delivers `null`.

The same query path handles recovery, so a snapshot fallback never counts as a
return to the server. Sync queries use the server only.

## 8. Transform

Transform runs the filter chain. It runs in two places: on a read or delivery, and
on publish.

```ts
interface ConfigFilter {
  readonly name: string;
  readonly order: number;
  onPublish?(context: ConfigFilterContext): void | Promise<void>;
  onResponse?(context: ConfigFilterContext): void | Promise<void>;
  close?(): void | Promise<void>;
}

interface ConfigFilterContext {
  readonly dataId: string;
  readonly group: string;
  readonly namespace: string;
  readonly source?: 'server' | 'snapshot' | 'failover';  // Absent on publish.
  readonly signal: AbortSignal;  // Aborted when the result is no longer needed.
  content: string;
  encryptedDataKey?: string;
}
```

`client.addConfigFilter(filter)` registers a filter, matching Java
`ConfigService#addConfigFilter`. A filter with the name of an existing filter is
ignored. Filters run in ascending `order`, and equal values keep the order in which
they were added.

Rules:

- `onPublish` runs for `publishSingle` and `publishConfigCas`. If it fails, the call
  rejects and nothing is sent.
- `onResponse` runs for every source, because
  [filters apply after content is selected](https://github.com/alibaba/nacos/blob/3.3.0/specs/en/client/client-local-cache-redo-spec.md#2-config-local-recovery).
  A filter uses `source` and `encryptedDataKey` to decide what to do.
- A filter works on a copy of the raw record. It cannot change cache state.
- Node.js uses hooks in place of Java's `IConfigFilterChain`. A filter cannot stop
  the chain except by failing.
- A filter fails by throwing. An error with `retryable: false` tells Deliver that
  retrying cannot help. Any other failure is retryable.
- `close()` on the client calls `close` on each filter.

## 9. Delivery

Delivery runs for an entry whenever a listener is due.

1. Take the effective record and its `version`. Abort any attempt for an older
   `version`.
2. Run `onResponse` once for this attempt.
3. Check that the entry is active and its `version` is unchanged. If not, drop the
   result.
4. Call each listener that is still due and has no callback in progress.
5. Record each outcome, as defined in section 9.2.

The filter runs once per attempt, not once per listener as in Java. Filter calls, which may
reach a remote service, then scale with attempts, not with listeners.

Filters do not run inside the per-key queue. A slow or hanging filter must not delay
a newer version or a failover switch. A newer `version` starts its own attempt, and
the result of the older attempt is dropped.

### 9.1 Latest State Only

A listener receives the latest effective state, not every version. If versions
change while a callback is in progress, the listener gets the latest one when it
finishes. This matches `inNotifying` in `CacheData`, which skips a busy listener and
tries again later. Pending work never accumulates per version.

A callback is in progress until it returns. If it returns a `Promise`, it is in
progress until that settles. A listener never has two callbacks in progress.

### 9.2 Outcomes

The success point matches Java `CacheData#safeNotifyListener`, where `lastCallMd5` is set
only after `receiveConfigInfo` returns. A failed callback is not treated as a delivery,
because the application may fail for a reason that goes away, such as a connection pool
being rebuilt.

| Outcome | `deliveredMd5` | Next step |
| --- | --- | --- |
| Callback returned, or its `Promise` fulfilled | Set to the delivered `md5` | None |
| Callback threw, or its `Promise` rejected | Unchanged | Goes to `error`. The listener stays due and is retried with the same transformed value for this `version` without running filters again. |
| Retryable filter failure | Unchanged | Goes to `error`. Retried for the same `version`. |
| Non-retryable filter failure | Unchanged | Goes to `error`. Retried only when `version` changes. |
| Dropped as out of date | Unchanged | The current `version` has its own attempt. |

`deliveredMd5` is set to the `md5` that the callback actually received, even if a newer
`version` committed in the meantime. The listener is then due again for the newer one.

A successful server query or filter run is not a delivery. Only the application's callback
decides it, so server sync state and delivery progress stay separate, as section 3 requires.

Each listener runs independently. One that fails does not affect the others, and a listener
that succeeded is never called again because another one failed.

Callbacks must tolerate being called again with the same value, because a failed callback
may already have applied part of its work.

### 9.3 Retry

Retry state is a property of the entry, not of a timer. An entry has at most one retry
scheduled. It exists while any listener is due and has no callback in progress, after a
callback or filter failure.

- The delay starts at 1 second, doubles, and is capped at 60 seconds.
- A retry calls the listeners that are due at that moment. A listener whose callback failed
  for the current `version` reuses the transformed value retained from that failed
  delivery, so the filter does not run again for it. Any due listener without such a
  retained value, such as one added since the failure or one whose filter attempt failed,
  needs a new attempt for the current `version`. When both kinds are due, the retained
  callbacks are retried and one new attempt runs for the rest.
- A callback failure alone never starts a new filter attempt, so a callback that keeps
  failing cannot cause repeated filter or KMS `Decrypt` calls.
- New content, deletion, and failover transitions commit a new `version`. That replaces the
  pending work, discards retained callback payloads, and resets the delay. Nothing older is
  retried.
- Removing one listener leaves the retry in place for the others, and discards that
  listener's retained callback payload.
- Removing the last listener, or calling `close()`, cancels it and discards retained
  payloads.

Java has no separate retry. Its listen loop calls `checkListenerMd5` about every 5 seconds,
and that calls every listener that is still due. Node.js reaches the same success point, but
schedules retries with backoff, so that a callback or filter that keeps failing does not run
at a fixed rate.

### 9.4 Callbacks That Never Settle

A callback that never returns, or whose `Promise` never settles, stays in progress. It is not
treated as a failure, so the listener is not called again while it is pending, and no other
callback starts for it.

- After 60 seconds the client emits one `error` with the code `NACOS_LISTENER_BLOCKED`. This
  matches the 60-second `LongNotifyHandler` warning in Java.
- Other listeners of the entry are unaffected.
- If the callback settles later, its outcome is recorded as usual.
- Unsubscribing the listener, or `close()`, stops tracking it. A later subscribe with the
  same function is a new listener, and starts with no progress.

### 9.5 First Delivery

A new listener has no `deliveredMd5`, so it is due as soon as the record is known. Adding a
listener never disturbs the progress of other listeners.

When the first listener creates the entry, the effective record is seeded through the same
source-selection path as `getConfig` (section 4), not by a bare server query. The selected
record is then delivered by the Delivery Rule.

| Situation when the entry is created | Effective record | Filter | First callback | `localRead` |
| --- | --- | --- | --- | --- |
| Failover file exists | Failover content | Runs | Once, with the failover content | Emitted |
| Failover read fails | Unknown; fenced from snapshot and server fallback until a later read resolves | Does not run | Not called; the failure goes to `error` | Not emitted |
| No failover, server returns a value or an empty string | The server value | Runs | Once, with that value | Not emitted |
| No failover, server confirms the config is missing | `null` | Does not run | Once, with `null` | Not emitted |
| No failover, network fails, snapshot present | The snapshot | Runs | Once, with the snapshot | Emitted |
| No failover, network fails, no snapshot | Unknown | Does not run | Not called; the failure goes to `error` | Not emitted |
| 401 or 403, snapshot present | Unknown; the snapshot is not used | Does not run | Not called; the failure goes to `error` | Not emitted |
| 401 or 403, failover file present | Failover content | Runs | Once, with the failover content | Emitted |

`localRead` is emitted for the seeding read, not once per listener. A listener added later to
an entry that already has a record receives that record without a new read.

A confirmed missing config and an unknown record are different. `null` means the server
confirmed absence. Unknown means no source produced a value, so the listener waits.

After the server recovers, an entry whose record is unknown is queried directly by the
connect and periodic sync paths (section 6); it is not left to change detection alone. The
first successful query commits a version and delivers the first callback. An entry that was
served from a snapshot re-queries the server, and the Delivery Rule delivers the server value
when it differs.

This keeps the 2.6.x behavior of delivering the current value at once. It differs from Java,
where `addListener` starts from the cached `md5`, and `getConfigAndSignListener` covers the
initial read.

### 9.6 Deletion And Empty Content

A deleted config has `content: null`. Listeners receive `null`, as in Java and 2.6.x, and
filters do not run.

An empty string is an ordinary value. Listeners receive `''`, filters run, and it is distinct
from `null`, so a change between the two is delivered.

## 10. Unsubscribe And Close

| Action | Effect |
| --- | --- |
| Remove one of several listeners | That listener gets no more callbacks. Other listeners are unaffected. |
| Remove the last listener | Discards the entry, cancels its work, and sends one un-listen request. |
| Unsubscribe, then subscribe again | Creates a new entry. Nothing from the old entry reaches the new one. |
| `close()` | Cancels all work, stops all timers, aborts filters, closes them, and drops queued push notifications. |

An active callback cannot be stopped, but no further one starts. When it settles, its outcome
is discarded, so it cannot advance the progress of a later subscription.

After every `await`, code checks that the client is open, that the entry is the same
object, and that the listener is still registered. This is the rule in
[Async Code](../design/code-style-spec.md#7-async-code).

Remote listen and un-listen requests for one key run in a per-key queue, so they
reach the server in order. A batch sync listen atomically occupies the queues of all
keys it covers: it waits for each covered key's earlier task and orders later tasks
behind it, while unrelated keys keep progressing. One held key must not block listen or
un-listen for another key. Short state commits use the same per-key queue. Filters and
callbacks do not.

## 11. Encryption

Config encryption is a `ConfigFilter`, not a separate path. The pipeline has no knowledge of
any encryption plugin, its formats, or its provider. It gives every encryption filter the same
guarantees:

- **One record.** Content and an optional `encryptedDataKey` travel and persist together, from
  every source, including a failover content file and its separate data key file. A reader
  never pairs them across versions, as section 5 requires. The raw snapshot file stores
  content only; the sidecar carries the content and data key pair, so raw content is never
  parsed as metadata.
- **Raw state.** Listen md5 values and snapshots use the raw content.
- **Opaque metadata.** The pipeline never infers plaintext, chooses an algorithm, rejects a
  record, or skips filters because of the source, the `dataId`, or a missing
  `encryptedDataKey`. A missing data key proves neither plaintext nor invalid ciphertext.
- **One filter path.** Every selected record that is not `null`, from the server, a snapshot,
  or a failover file, goes through `onResponse` the same way.
- **One failure contract.** A filter fails by throwing, and marks the failure with `retryable`.
  The pipeline does not interpret provider errors.
- **Publish.** `onPublish` may set `content` and `encryptedDataKey`. The pipeline sends them
  unchanged.
- **No dependency.** The pipeline and its tests run without any encryption plugin installed.

The Aliyun KMS rules, including `cipher-` prefixes, envelope and direct modes, data key
validation, and failover handling, are in the
[KMS Encryption Plugin Spec](./kms-encryption-plugin-spec.md).

## 12. Required Behavior

These cases come from the review of #157. The Test Design Spec turns them into scenarios.
They use stub filters, which accept records with and without `encryptedDataKey`, pass
content through, or fail asynchronously. They need no encryption plugin.

| Case | Expected result | Rule |
| --- | --- | --- |
| `S -> F -> S`, server unchanged | Listener receives S, F, S. | 3.1, 7 |
| `S -> F1 -> F2 -> S` | Listener receives S, F1, F2, S. | 3.1, 7 |
| `F` has the same md5 as `S` | No extra callback, and no stale marker. | 3.1 |
| Failover removed, server down | `F` stays effective, and recovery stays pending until a direct query succeeds or confirms absence; an empty `changedConfigs` response cannot mark it consistent. | 7 |
| Server config deleted during failover | After failover ends, the listener receives `null`. | 7, 9.6 |
| Filter fails, second listener joins, filter recovers | Both listeners receive the value with no new publish. | 9.3 |
| Slow filter for A, newer B commits | The listener receives B. A is dropped, in either completion order. | 9 |
| Failed A, newer B with another data key | A's retry is cancelled, and the listener ends on B. | 9.3 |
| Filter pending, failover appears | The listener receives `F` at once. The late server result does not replace it. | 6, 9 |
| Removing one listener during a retry | Others still recover. | 9.3, 10 |
| Removing the last listener, or `close()`, during a retry | Timers are cleared and late results are silent. | 10 |
| Unsubscribe and subscribe again during a filter call | The new subscription gets the value exactly once. | 3, 10 |
| Records with and without `encryptedDataKey`, from each source | The filter receives each record unchanged, including a failover record with its data key file, and the pipeline rejects none of them by itself. | 11 |
| Failover read fails for an entry | The error is reported, its delivered state is preserved, and it is not replaced by snapshot or server data or processed by queries, listens, or pushes until a later read resolves; other entries continue. | 5, 6 |
| Content and `encryptedDataKey` saved, then read from the snapshot | They come back as the same pair, and deleting or directly saving raw content keeps the pair consistent. | 5, 11 |
| Raw content that looks like snapshot metadata | Stored and served unchanged; legacy raw 2.6.x snapshot files remain raw content. | 5 |
| Stale listen response after a newer query failure | Cannot restore consistency, clear the listen md5, or start a query. | 6 |
| Query response, failure, or seed started before disconnect | Dropped; it cannot commit, report, save a snapshot, or register a listen after the disconnect. | 6 |
| Push from an old connection epoch | Ignored, with no query, state change, public `configChanged` event, or error; acknowledged with its `requestId` on the originating writable stream only. | 6 |
| Direct `getConfig` response from an old connection epoch | Not saved or returned as server content; snapshot fallback or rejection applies. | 4 |
| Push captured before `close()` runs afterward | Acknowledged with its `requestId` without emitting `configChanged`; no query, state change, listener call, or write to a closed stream. | 6, 10 |
| Snapshot save or delete from a superseded query, disconnect, or close | Restores the previous raw and sidecar pair before dropping the result. | 5, 6 |
| Public `configChanged` observer throws | Observer failure is reported through `error`; the push is still acknowledged and delivered. | 6 |
| Filter fails asynchronously, from each source | No listener progress advances. | 9.2, 11 |
| Two listeners, one rejects once, no new publish | The failed one receives the value on a retry without the filter running again. The other is not called again. | 9.2, 9.3 |
| Same, with the filter failing first | Both receive the value once the filter recovers, and each exactly once. The callback retry after recovery does not run the filter again. | 9.2, 9.3 |
| Filter succeeds, then one listener rejects; another listener joins before the retry | The failed listener's retry reuses its transformed value, while the new listener runs a new attempt. | 9.3 |
| Same, newer value before the retry | The failed listener receives only the newer value. | 9.1, 9.3 |
| Same, config deleted before the retry | The failed listener receives `null`. | 9.3, 9.6 |
| Same, failover appears before the retry | The failed listener receives `F`. | 7, 9.3 |
| Same, failed listener removed before the retry | It is not called again, and the other listener is unaffected. | 9.3, 10 |
| Same, `close()` before the retry | No callback. Timers are cleared. | 10 |
| Listener fails every time | Retried with a delay capped at 60 seconds. Other listeners are not called again, and callback retries do not run the filter again. | 9.3 |
| Callback never settles | Not called again while pending. One `error` after 60 seconds. Others are unaffected. | 9.4 |
| Callback settles after unsubscribe and subscribe again | Its outcome does not advance the new subscription. | 9.4, 10 |
| Disconnect, config changes, reconnect | The listener receives the change. | 6 |
| Snapshot write fails, then the server is down | The previous complete record is used. | 5 |
| Server returns empty content, then is down after a restart | The empty string is served from the snapshot. | 4, 5 |
| Config changes between `''` and missing | Each change is delivered, as `''` and `null`. | 3, 9.6 |
| Authorization rejected, failover file present | The failover content is served. | 4 |

## 13. Transport

HTTP is frozen in 3.x, so this pipeline and `addConfigFilter` exist on gRPC only, and so does
any encryption plugin. If a 2.7.x release adds KMS over HTTP, its users must move to gRPC to
keep KMS in 3.x, and the migration guide must say so. The author of #157 agreed in the review
of #164.
