/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

'use strict';

const fs = require('node:fs');

try {
  const { version } = JSON.parse(fs.readFileSync('packages/client/package.json', 'utf8'));
  const match =
    typeof version === 'string' &&
    version.match(/^3\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(beta|rc)\.(?:0|[1-9]\d*))?$/);
  if (!match || match[0] !== version) {
    throw new Error(
      `Unsupported client version ${JSON.stringify(version)}; expected 3.x.y[-beta.N|-rc.N].`,
    );
  }

  const tag = match[1] === 'beta' ? 'next' : match[1] === 'rc' ? 'rc' : 'latest';
  const { RELEASE_EVENT: event, RELEASE_REF: ref = '', RELEASE_REF_NAME: refName } = process.env;
  if (event !== 'push' && event !== 'workflow_dispatch') {
    throw new Error('Release policy only supports push and workflow_dispatch events.');
  }
  if (event === 'push' && !ref.startsWith('refs/tags/')) {
    throw new Error('A release push requires a tag ref.');
  }
  if (
    ref.startsWith('refs/tags/') &&
    (ref !== `refs/tags/v${version}` || refName !== `v${version}`)
  ) {
    throw new Error(`Tag ${JSON.stringify(refName)} does not match client version v${version}.`);
  }
  if (event === 'workflow_dispatch' && process.env.RELEASE_TAG !== tag) {
    throw new Error(
      `Requested dist-tag ${JSON.stringify(process.env.RELEASE_TAG)} does not match ${version}; expected ${tag}.`,
    );
  }

  // Beta keeps independent bridge versions until the first rc release.
  const publishBridges = tag === 'rc' || tag === 'latest';
  if (publishBridges) {
    for (const name of ['nacos', 'nacos-naming', 'nacos-config']) {
      const bridge = JSON.parse(fs.readFileSync(`packages/${name}/package.json`, 'utf8'));
      if (bridge.version !== version) {
        throw new Error(
          `packages/${name} version ${JSON.stringify(bridge.version)} does not match client version ${version}.`,
        );
      }
    }
  }

  const output = `tag=${tag}\npublishBridges=${publishBridges}\n`;
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, output);
  }
  process.stdout.write(output);
} catch (error) {
  console.error(`Release policy: ${error.message}`);
  process.exitCode = 1;
}
