# nacos-config

The 3.x `nacos-config` package is an import-compatibility bridge that re-exports
`@nacos-group/client/config`: `NacosConfigClient` and its public option and
listener types.

## Install

This checkout prepares unreleased 3.x. Bridges are not published during beta;
they start at `3.0.0-rc.1`. Use this command only after the corresponding rc and
dist-tag have been published, not merely after this PR is merged:

```bash
npm install nacos-config@rc
```

```js
const { NacosConfigClient } = require('nacos-config');
// Preferred entry for new code:
const config = require('@nacos-group/client/config');
```

Requires Node.js >=18. The bridge preserves the import entry point only; it
contains no runtime implementation and does not guarantee a transparent
behavioral upgrade. Historical internal exports are not retained.

See the repository README for
[package migration notes](https://github.com/nacos-group/nacos-sdk-nodejs#package-migration-notes),
[compatibility](https://github.com/nacos-group/nacos-sdk-nodejs#compatibility), and
[usage](https://github.com/nacos-group/nacos-sdk-nodejs#usage).
See the [client README](https://github.com/nacos-group/nacos-sdk-nodejs/blob/master/packages/client/README.md)
for the supported package entry points.

## License

[Apache License V2](https://github.com/nacos-group/nacos-sdk-nodejs/blob/master/LICENSE)
