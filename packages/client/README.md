# @nacos-group/client

Nacos client for Node.js, with naming and config in one package.

```bash
npm install @nacos-group/client
```

```js
const { NacosNamingClient } = require('@nacos-group/client/naming');
const { NacosConfigClient } = require('@nacos-group/client/config');
```

The package root re-exports both clients. Subpaths:

| Entry                        | Exports                                |
| ---------------------------- | -------------------------------------- |
| `@nacos-group/client`        | All stable public exports.             |
| `@nacos-group/client/naming` | `NacosNamingClient` and naming models. |
| `@nacos-group/client/config` | `NacosConfigClient` and config models. |

Requires Node.js 18 or later. The default transport is gRPC (Nacos 2.x and 3.x);
`transport: 'http'` is available for Nacos 2.x. See the
[repository README](https://github.com/nacos-group/nacos-sdk-nodejs#readme) for usage,
options, and migration notes.

## License

[Apache License 2.0](https://github.com/nacos-group/nacos-sdk-nodejs/blob/master/LICENSE)
