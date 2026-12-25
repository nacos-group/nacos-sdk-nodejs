# @nacos-group/client

Nacos client for Node.js, with naming and config in one package.

This checkout contains unreleased 3.x. The install commands below require the
corresponding version and dist-tag to have been published.

```bash
# After beta publication:
npm install @nacos-group/client@next
# After rc publication:
npm install @nacos-group/client@rc
# After stable 3.x publication as latest:
npm install @nacos-group/client
```

Beta publishes only this package. Legacy bridges start at `3.0.0-rc.1` and can
be installed as `nacos@rc`, `nacos-naming@rc`, or `nacos-config@rc` only after that
rc is published. See [release channels](https://github.com/nacos-group/nacos-sdk-nodejs#release-channels).

```js
const { NacosNamingClient } = require('@nacos-group/client/naming');
const { NacosConfigClient } = require('@nacos-group/client/config');
```

The package root re-exports both clients. Subpaths:

| Entry                        | Exports                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `@nacos-group/client`        | Both clients, `Instance`, `ServiceInfo`, and config-filter exports including `ConfigEncryptionFilter`.  |
| `@nacos-group/client/naming` | `NacosNamingClient`, `Instance`, and `ServiceInfo`.                                                     |
| `@nacos-group/client/config` | `NacosConfigClient` and config-filter exports including `ConfigEncryptionFilter` and `AliyunKmsClient`. |

Each entry also exports its public option, listener, and model types. Internal
workers, proxies, reactors, snapshots, and transport/codec classes are not public
exports. The rc bridges forward these same public entries without retaining
historical internal names.

Config encryption setup, supported formats, and limitations are described under
[Config Encryption Filter (KMS)](https://github.com/nacos-group/nacos-sdk-nodejs#config-encryption-filter-kms).

Requires Node.js >=18. See the repository README for
[compatibility](https://github.com/nacos-group/nacos-sdk-nodejs#compatibility),
[usage](https://github.com/nacos-group/nacos-sdk-nodejs#usage),
[options](https://github.com/nacos-group/nacos-sdk-nodejs#client-options), and
[package migration notes](https://github.com/nacos-group/nacos-sdk-nodejs#package-migration-notes).
The migration notes distinguish this checkout's package/toolchain work from the
3.x runtime targets; preserving an import does not guarantee unchanged behavior.

## License

[Apache License 2.0](https://github.com/nacos-group/nacos-sdk-nodejs/blob/master/LICENSE)
