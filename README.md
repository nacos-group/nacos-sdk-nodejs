# nacos-sdk-nodejs

[![NPM version][npm-image]][npm-url]

[npm-image]: https://img.shields.io/npm/v/@nacos-group/client.svg?style=flat-square
[npm-url]: https://www.npmjs.com/package/@nacos-group/client

[Nacos](https://nacos.io/en-us/) Node.js SDK

## Install

This checkout contains the **unreleased 3.x SDK**. The install commands below
require the corresponding version and dist-tag to have been published.

```bash
# After a beta release is published:
npm install @nacos-group/client@next

# After a release candidate is published:
npm install @nacos-group/client@rc

# After the stable 3.x release is published as latest:
npm install @nacos-group/client
```

Beta publishes only `@nacos-group/client`, not the legacy bridge packages.
Starting with `3.0.0-rc.1`, the legacy names are planned as bridges; only after
that rc is published can applications install them with:

```bash
npm install nacos@rc
npm install nacos-naming@rc
npm install nacos-config@rc
```

## Compatibility

The 3.x rows describe the intended server/transport support, not completion of
all 3.x runtime targets in this checkout.

| Node.js SDK | Nacos Server | Transport                      |
| ----------- | ------------ | ------------------------------ |
| 3.x         | 3.x          | gRPC only (default)            |
| 3.x         | 2.5+         | gRPC (default) / HTTP (opt-in) |
| 2.x         | 2.x / 1.x    | HTTP                           |

> **Note:** The 3.x SDK requires Node.js >=18 and Nacos Server >=2.5. HTTP is
> opt-in for Nacos 2.5+ only; Nacos 3.x supports only gRPC. Earlier 2.x servers
> are not part of the 3.x compatibility baseline.

## Package migration notes

Replace the legacy package imports with the single package or its domain
subpaths:

```js
// Before (legacy packages):
const { NacosNamingClient, NacosConfigClient } = require('nacos');
// Or import each domain separately:
const naming = require('nacos-naming');
const config = require('nacos-config');
```

```js
// After (single package):
const { NacosNamingClient, NacosConfigClient } = require('@nacos-group/client');
// Or import each domain separately:
const naming = require('@nacos-group/client/naming');
const config = require('@nacos-group/client/config');
```

- Use Node.js >=18 and Nacos Server >=2.5. With gRPC, the server's gRPC port must
  be reachable: by default it is the server port +1000 (for example, `8848`
  requires `9848`). HTTP is an explicit opt-in via `transport: 'http'` for Nacos
  2.5+ only; it is unavailable on Nacos 3.x.
- The rc bridges forward `nacos` to the package root, `nacos-naming` to `/naming`,
  and `nacos-config` to `/config`. They preserve public import entry points, not
  a transparent behavioral upgrade. Historical internal exports are not retained.
- Public runtime exports are `NacosConfigClient` from `/config`, and
  `NacosNamingClient`, `Instance`, and `ServiceInfo` from `/naming`; the root
  combines both lists. Workers, proxies, reactors, snapshots, and transport/codec
  implementation classes are not part of these public entries.
- This checkout covers toolchain and package migration, not all 3.x runtime
  targets. The full behavioral migration guide will be completed during the rc
  stage; section 9.1 of the
  [implementation spec](specs/en/sdk/sdk-nodejs-impl-spec.md#91-released-26x-to-30)
  describes the target, not behavior already delivered by this checkout.
- Keep **released npm 2.6.3** and **unreleased `master`** separate. Released 2.6.3
  is HTTP-only and is the user compatibility baseline. The unreleased gRPC work
  on `master` is not a released contract; its defects must not be treated as
  behavior to preserve for 2.6.3 users. Do not mix their examples or guarantees.

## Usage

### Service Discovery

```js
const { NacosNamingClient } = require('@nacos-group/client/naming');

const client = new NacosNamingClient({
  logger: console,
  serverList: '127.0.0.1:8848',
  namespace: 'public',
  // transport: 'http',  // use HTTP API (Nacos 2.5+ only, removed in 3.x)
  // username: 'nacos',
  // password: 'nacos',
});
await client.ready();

const serviceName = 'nodejs.test.domain';

// register instance
await client.registerInstance(serviceName, {
  ip: '1.1.1.1',
  port: 8080,
});

// subscribe to instance changes (push notification)
client.subscribe(serviceName, (hosts) => {
  console.log(hosts);
});

// query all instances
const hosts = await client.getAllInstances(serviceName);
console.log(hosts);

// select healthy instances only
const healthy = await client.selectInstances(serviceName);
console.log(healthy);

// deregister instance
await client.deregisterInstance(serviceName, {
  ip: '1.1.1.1',
  port: 8080,
});
```

### Config Service

```js
const { NacosConfigClient } = require('@nacos-group/client/config');

const configClient = new NacosConfigClient({
  serverAddr: '127.0.0.1:8848',
  namespace: 'public',
  // transport: 'http',  // use HTTP API (Nacos 2.5+ only, removed in 3.x)
  // username: 'nacos',
  // password: 'nacos',
});
await configClient.ready();

// publish config
await configClient.publishSingle('test', 'DEFAULT_GROUP', 'hello=world');

// publish config with CAS (compare-and-set):
// succeeds only when the md5 of the current server-side config equals casMd5
const crypto = require('crypto');
const currentContent = await configClient.getConfig('test', 'DEFAULT_GROUP');
const casMd5 = crypto
  .createHash('md5')
  .update(currentContent || '')
  .digest('hex');
const published = await configClient.publishConfigCas(
  'test',
  'DEFAULT_GROUP',
  'hello=nacos',
  casMd5,
);
console.log('cas publish:', published); // false when casMd5 mismatched

// get config
const content = await configClient.getConfig('test', 'DEFAULT_GROUP');
console.log('content:', content);

// subscribe to config changes (push notification)
configClient.subscribe({ dataId: 'test', group: 'DEFAULT_GROUP' }, (content) => {
  console.log('config changed:', content);
});

// remove config
await configClient.remove('test', 'DEFAULT_GROUP');
```

### Config Encryption Filter (KMS)

Config encryption is an optional `ConfigFilter` on the gRPC transport. Register it explicitly with `addConfigFilter`; it is not enabled by default. `addConfigFilter` is rejected on HTTP.

```js
const { NacosConfigClient, ConfigEncryptionFilter } = require('@nacos-group/client/config');

const options = {
  serverAddr: '127.0.0.1:8848',
  accessKey: 'AccessKeyId',
  secretKey: 'AccessKeySecret',
  // kmsKeyId: 'alias/acs/mse', // default
  kmsRegionId: 'cn-hangzhou',
  // kmsEndpoint: 'kms.cn-hangzhou.aliyuncs.com', // alternative to kmsRegionId
};

const configClient = new NacosConfigClient(options);
configClient.addConfigFilter(new ConfigEncryptionFilter(options));
await configClient.ready();

await configClient.publishSingle('cipher-kms-aes-256-app', 'DEFAULT_GROUP', 'db.password=secret');
const plaintext = await configClient.getConfig('cipher-kms-aes-256-app', 'DEFAULT_GROUP');
console.log(plaintext);
```

`ConfigEncryptionFilter` reuses the shared Aliyun RAM credential options (`accessKey`/`secretKey`, STS, ECS role, credentials URI, or `aliyunCredentialsProvider`). The built-in `AliyunKmsClient` loads `@alicloud/kms20160120` lazily on the first KMS call; install that package when using the built-in client. It requires at least one of `kmsRegionId` (or a resolved `signatureRegionId` fallback) and `kmsEndpoint`; configure `kmsEndpoint` instead of `kmsRegionId` when using a custom or instance endpoint. If neither is available, the built-in client fails once with a non-retryable configuration error before loading the KMS SDK. Plain configs and custom `kmsClient`/`kmsClientFactory` clients do not require these options.

- `cipher-kms-aes-128-*` and `cipher-kms-aes-256-*` use KMS `GenerateDataKey` and AES/ECB/PKCS5Padding. Publish sends the ciphertext and `encryptedDataKey`; reads require and decrypt the data key.
- Other `cipher-*` records pass content directly to KMS `Encrypt` and `Decrypt`, without an `encryptedDataKey`.
- Non-`cipher-*` records and blank content pass through unchanged. The default key id is `alias/acs/mse`. A blank provider EDK or direct ciphertext is rejected as non-retryable before any publish or CAS write.

The filter keeps no local data-key cache and has no plaintext fallback. Every envelope read calls KMS `Decrypt`; a KMS failure rejects `getConfig` and leaves listener deliveries at their previous version. Transient failures are retried with the pipeline's normal backoff and can recover without a server update. Failover records are read from `<cacheDir>/failover/<key>` and, for envelope records, `<cacheDir>/encrypted-data-key/failover/<key>`; there is no failover plaintext bypass. Failover change detection uses the actual content and trimmed data key, so a key-only correction or replacement with preserved timestamps is still observed. Pair reads are retried a bounded number of times; a transient failover read error preserves the last delivered value and is retried on the next check. A coordinated writer can add an optional generation manifest at `<cacheDir>/failover-generation/<key>` (JSON marker `__nacos_failover_generation_v1__`, SHA-256 hashes of content and trimmed EDK), written atomically after both files, to fence strict pairing. Without a manifest, updates that complete during a read are retried, but an uncoordinated writer that pauses between the two file writes cannot be strictly fenced.

Limitations:

- ClientKey and DKMS are not built into `AliyunKmsClient`. Supply a custom `IKmsClient` through `kmsClient` or `kmsClientFactory`; it receives the optional per-call `{ signal }` argument.
- The legacy Secret Manager credential options (`alibabaCloudSecretName`, `secretManagerClient`) are not part of this filter. Use `aliyunCredentialsProvider` or another shared credential provider.
- `getConfig()` returns plaintext, while the server-side CAS MD5 is computed over the stored encrypted record. A MD5 computed from `getConfig()` therefore does not match an encrypted record; `publishConfigCas` forwards `casMd5` unchanged, but obtaining the raw record MD5 or a separate metadata token is not exposed yet.
- The shared envelope wire format is tested against fixed Java, Go, and Python vectors. Direct `cipher-*` records are not a generic adapter for arbitrary Java `ConfigFilter` algorithms. HTTP encryption is not part of 3.x.

## Transport

The SDK supports two transport protocols:

| Transport        | Protocol        | Server Version   | Description                                                      |
| ---------------- | --------------- | ---------------- | ---------------------------------------------------------------- |
| `grpc` (default) | gRPC + Protobuf | Nacos 2.5+ / 3.x | Bidirectional streaming, server push, connection-based heartbeat |
| `http`           | HTTP REST API   | Nacos 2.5+ only  | Long-polling, UDP push, explicit heartbeat                       |

gRPC advantages over HTTP:

- **Real-time push** — server pushes service/config changes instantly via bidirectional streaming
- **No UDP dependency** — service discovery push works without UDP port
- **Connection heartbeat** — no explicit beat API needed for ephemeral instances
- **Auto reconnect** — exponential backoff with automatic re-registration and re-subscription

## APIs

### Service Discovery

- `registerInstance(serviceName, instance, [groupName])` Register an instance to service.
  - serviceName {String} Service name
  - instance {Instance}
    - ip {String} IP of instance
    - port {Number} Port of instance
    - [weight] {Number} weight of the instance, default is 1.0; an explicit 0 is preserved
    - [ephemeral] {Boolean} active until the client is alive, default is true
    - [clusterName] {String} Virtual cluster name
    - [metadata] {Object} Metadata of instance
  - [groupName] {String} group name, default is `DEFAULT_GROUP`
- `deregisterInstance(serviceName, instance, [groupName])` Delete instance from service.
  - serviceName {String} Service name
  - instance {Instance}
    - ip {String} IP of instance
    - port {Number} Port of instance
  - [groupName] {String} group name, default is `DEFAULT_GROUP`
- `getAllInstances(serviceName, [groupName], [clusters], [subscribe])` Query instance list of service.
  - serviceName {String} Service name
  - [groupName] {String} group name, default is `DEFAULT_GROUP`
  - [clusters] {String} Cluster names
  - [subscribe] {Boolean} whether subscribe the service, default is true
- `selectInstances(serviceName, [groupName], [clusters], [healthy], [subscribe])` Select healthy instances of service.
  - serviceName {String} Service name
  - [groupName] {String} group name, default is `DEFAULT_GROUP`
  - [clusters] {String} Cluster names
  - [healthy] {Boolean} filter healthy instances, default is true
  - [subscribe] {Boolean} whether subscribe the service, default is true
- `selectOneHealthyInstance(serviceName, [groupName], [clusters], [subscribe])` Select one healthy instance of service with weighted random load balancing (aligned with the Java SDK `NamingService#selectOneHealthyInstance`). Returns null when no healthy and enabled instance with a positive weight is available.
  - serviceName {String} Service name
  - [groupName] {String} group name, default is `DEFAULT_GROUP`
  - [clusters] {String} Cluster names
  - [subscribe] {Boolean} whether subscribe the service, default is true
- `getServerStatus()` Get the status of nacos server, 'UP' or 'DOWN'.
- `subscribe(info, listener)` Subscribe the instances of the service
  - info {Object|String} service info, if type is string, it's the serviceName
  - listener {Function} the listener function
- `unSubscribe(info, [listener])` Unsubscribe the instances of the service
  - info {Object|String} service info, if type is string, it's the serviceName
  - listener {Function} the listener function, if not provided, will unsubscribe all listeners

### Config Service

- `getConfig(dataId, group)` Get config content.
  - dataId {String} data id
  - group {String} group name
- `publishSingle(dataId, group, content)` Publish config.
- `publishConfigCas(dataId, group, content, casMd5)` Publish config with CAS semantics, succeeds only when the md5 of the current server-side config equals `casMd5` (aligned with Java SDK `ConfigService#publishConfigCas`).
  - dataId {String} data id
  - group {String} group name
  - content {String} content to publish
- `remove(dataId, group)` Remove config.
  - dataId {String} data id
  - group {String} group name
- `subscribe(info, listener)` Subscribe to config changes.
  - info {Object} `{ dataId, group }`
  - listener {Function} callback with new content
- `unSubscribe(info, [listener])` Unsubscribe from config changes.
  - info {Object} `{ dataId, group }`
  - listener {Function} optional, remove all listeners when null
- `addConfigFilter(filter)` Register a config filter on the gRPC transport, such as `ConfigEncryptionFilter`; see [Config Encryption Filter (KMS)](#config-encryption-filter-kms).

### Client Options

#### NacosNamingClient

| Option     | Type            | Default    | Description                                     |
| ---------- | --------------- | ---------- | ----------------------------------------------- |
| logger     | Object          | `console`  | Logger instance                                 |
| serverList | String/String[] | _required_ | Nacos server addresses, e.g. `'127.0.0.1:8848'` |
| namespace  | String          | `'public'` | Namespace ID                                    |
| transport  | String          | `'grpc'`   | Transport protocol: `'grpc'` or `'http'`        |
| username   | String          |            | Authentication username                         |
| password   | String          |            | Authentication password                         |
| ssl        | Boolean         | `false`    | Use TLS/SSL                                     |

#### NacosConfigClient

| Option     | Type            | Default    | Description                              |
| ---------- | --------------- | ---------- | ---------------------------------------- |
| serverAddr | String/String[] | _required_ | Nacos server addresses                   |
| namespace  | String          | `'public'` | Namespace ID                             |
| transport  | String          | `'grpc'`   | Transport protocol: `'grpc'` or `'http'` |
| username   | String          |            | Authentication username                  |
| password   | String          |            | Authentication password                  |
| ssl        | Boolean         | `false`    | Use TLS/SSL                              |

## Aliyun RAM Authentication

Starting from version `2.6.3`, the SDK supports more Aliyun RAM identity configuration methods. All methods are finally resolved to `AccessKeyId`, `AccessKeySecret`, and optional `SecurityToken`, then the SDK generates the same Nacos authentication fields as before:

- Config client: `Spas-AccessKey`, `timeStamp`, `Spas-Signature`, and optional `Spas-SecurityToken`.
- Naming client: `signature`, `data`, `ak`, `app`, and optional `Spas-SecurityToken`.

Legacy AK/SK configuration is still supported and keeps the same behavior:

```js
const configClient = new NacosConfigClient({
  serverAddr: '127.0.0.1:8848',
  accessKey: 'AccessKeyId',
  secretKey: 'AccessKeySecret',
});

const namingClient = new NacosNamingClient({
  logger,
  serverList: '127.0.0.1:8848',
  ak: 'AccessKeyId',
  sk: 'AccessKeySecret',
  appName: 'appName',
});
```

Static STS credentials can be configured directly:

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  alibabaCloudAccessKeyId: 'AccessKeyId',
  alibabaCloudAccessKeySecret: 'AccessKeySecret',
  alibabaCloudSecurityToken: 'SecurityToken',
};
```

You can also use environment variables:

```bash
export ALIBABA_CLOUD_ACCESS_KEY_ID=AccessKeyId
export ALIBABA_CLOUD_ACCESS_KEY_SECRET=AccessKeySecret
export ALIBABA_CLOUD_SECURITY_TOKEN=SecurityToken
```

Credentials URI can be used when credentials are provided by a local or remote HTTP endpoint. The endpoint should return JSON containing `AccessKeyId`, `AccessKeySecret`, optional `SecurityToken`, and optional `Expiration`.

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  alibabaCloudCredentialsUri: 'http://127.0.0.1:8080/credentials',
};
```

Static security credentials JSON is supported with the Java client compatible key:

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  securityCredentials: JSON.stringify({
    AccessKeyId: 'AccessKeyId',
    AccessKeySecret: 'AccessKeySecret',
    SecurityToken: 'SecurityToken',
  }),
};
```

Security credentials URL and ECS RAM role name are also supported:

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  securityCredentialsUrl: 'http://127.0.0.1:8080/security-credentials',
  cacheSecurityCredentials: true,
  timeToRefreshInMillisecond: 3 * 60 * 1000,
};

const ecsRoleOptions = {
  serverAddr: '127.0.0.1:8848',
  ramRoleName: 'example-role-name',
};
```

Java-style property names are accepted as aliases:

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  'security.credentials.url': 'http://127.0.0.1:8080/security-credentials',
  'ram.role.name': 'example-role-name',
  'cache.security.credentials': true,
  'time.to.refresh.in.millisecond': 3 * 60 * 1000,
};
```

For v4 signing, configure `signatureRegionId`. When this option is set, the SDK derives the v4 signing key and adds `signatureVersion: 'v4'`.

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  accessKey: 'AccessKeyId',
  secretKey: 'AccessKeySecret',
  signatureRegionId: 'cn-hangzhou',
};
```

For RoleArn, OIDC/RRSA, KMS secret rotation, or other custom credential sources, provide `aliyunCredentialsProvider` or `alibabaCloudCredentialsProvider`. The provider is responsible for obtaining temporary credentials from Aliyun STS or another credential source. The SDK only consumes the returned three credential elements and then signs Nacos requests.

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  aliyunCredentialsProvider: async () => {
    return {
      AccessKeyId: 'AccessKeyId',
      AccessKeySecret: 'AccessKeySecret',
      SecurityToken: 'SecurityToken',
    };
  },
};
```

RoleArn AssumeRole example:

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  aliyunCredentialsProvider: createRoleArnProvider({
    accessKeyId: 'AccessKeyId',
    accessKeySecret: 'AccessKeySecret',
    securityToken: 'OptionalSecurityToken',
    roleArn: 'acs:ram::123456789012****:role/example-role',
    roleSessionName: 'nacos-nodejs-sdk',
    policy: '{"Version":"1","Statement":[]}',
    roleSessionExpiration: 3600,
  }),
};

function createRoleArnProvider(options) {
  let cachedCredentials;
  return async () => {
    if (
      cachedCredentials &&
      Date.parse(cachedCredentials.Expiration) - Date.now() > 3 * 60 * 1000
    ) {
      return cachedCredentials;
    }
    // Call Aliyun STS AssumeRole with options.roleArn, options.roleSessionName,
    // options.policy, options.roleSessionExpiration, and the source AK/SK.
    cachedCredentials = await assumeRoleByAliyunSdk(options);
    return {
      AccessKeyId: cachedCredentials.AccessKeyId,
      AccessKeySecret: cachedCredentials.AccessKeySecret,
      SecurityToken: cachedCredentials.SecurityToken,
      Expiration: cachedCredentials.Expiration,
    };
  };
}
```

OIDC/RRSA example:

```js
const clientOptions = {
  serverAddr: '127.0.0.1:8848',
  aliyunCredentialsProvider: createOidcRoleArnProvider({
    roleArn: process.env.ALIBABA_CLOUD_ROLE_ARN,
    roleSessionName: process.env.ALIBABA_CLOUD_ROLE_SESSION_NAME || 'nacos-nodejs-sdk',
    oidcProviderArn: process.env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN,
    oidcTokenFile: process.env.ALIBABA_CLOUD_OIDC_TOKEN_FILE,
    policy: process.env.ALIBABA_CLOUD_POLICY,
    roleSessionExpiration: Number(process.env.ALIBABA_CLOUD_ROLE_SESSION_EXPIRATION || 3600),
  }),
};

function createOidcRoleArnProvider(options) {
  let cachedCredentials;
  return async () => {
    if (
      cachedCredentials &&
      Date.parse(cachedCredentials.Expiration) - Date.now() > 3 * 60 * 1000
    ) {
      return cachedCredentials;
    }
    // Read options.oidcTokenFile, then call Aliyun STS AssumeRoleWithOIDC
    // with options.roleArn, options.roleSessionName, options.oidcProviderArn,
    // options.policy, and options.roleSessionExpiration.
    cachedCredentials = await assumeRoleWithOidcByAliyunSdk(options);
    return {
      AccessKeyId: cachedCredentials.AccessKeyId,
      AccessKeySecret: cachedCredentials.AccessKeySecret,
      SecurityToken: cachedCredentials.SecurityToken,
      Expiration: cachedCredentials.Expiration,
    };
  };
}
```

## Release channels

The 3.x publish workflow derives `next` for beta, `rc` for release candidates,
and `latest` for stable versions. Beta publishes only `@nacos-group/client`;
the three bridge packages start at rc.

2.x keeps its separate maintenance source checkout and existing build/Lerna
release flow. From that checkout, `sh scripts/publish.sh --npm-tag v2` builds and
publishes with the `v2` dist-tag; never use the untagged `latest` default once 3.x
owns that channel. The 3.x workflow does not build or publish the 2.x source tree.

For already published 2.x versions, invoke this checkout's updated `scripts/tag.sh`
through `bash`, passing `v2` and using the maintenance checkout as the working
directory.
It validates the three published legacy packages (`nacos`, `nacos-naming`,
`nacos-config`) before assigning `v2`, and refuses other tags or 3.x versions.
It does not require `nacos-common` or matching package versions. It changes
registry tags; it does not build or publish packages.

## Development

Use Node.js >=18 and **pnpm 10.34.9** for this checkout.

```bash
pnpm install
pnpm run build      # tsc for every package
pnpm run typecheck  # check TypeScript without emitting files
pnpm run lint       # ESLint flat config
pnpm run format     # changed files only
pnpm run test:unit  # server-free tests
pnpm run test:contract
pnpm run test:package
```

Formatting checks files changed since the merge base with `origin/master`, including
staged, unstaged, and untracked files. Set `FORMAT_BASE` to choose another comparison
commit; CI uses the PR base or the previous push commit. `pnpm run format:fix` formats
the same file set without reformatting unrelated legacy files.

Integration suites need a server: `test:integration:grpc` expects Nacos 3.x and
`test:integration:http` expects Nacos 2.5.5. Sources live in `packages/client/src`,
with one directory per domain (`common`, `remote`, `auth`, `address`, `config`, `naming`).
Tests live under `test/` and their coverage is tracked in `test/COVERAGE.md`.

## Questions & Suggestions

Please let us know how can we help. Do check out [issues](https://github.com/nacos-group/nacos-sdk-nodejs/issues) for bug reports or suggestions first.

PR is welcome.

## Contributing

We welcome contributions of all kinds. Read [CONTRIBUTING.md](./CONTRIBUTING.md) (or [中文](./CONTRIBUTING_zh.md)) before you start.

- Look for issues labelled `good first issue` or `help wanted`.
- Check the roadmap in [#162](https://github.com/nacos-group/nacos-sdk-nodejs/issues/162).
- Claim an issue by commenting `/assign`; release it with `/unassign`.

## License

[Apache License V2](LICENSE)
