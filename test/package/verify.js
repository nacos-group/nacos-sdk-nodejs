/**
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Package gate: PKG-01, PKG-02, PKG-03, PKG-04, PKG-05, PKG-06, PKG-07.
// Packs every publishable package, installs the tarballs into a clean project
// outside the workspace, and exercises the published entry points.

'use strict';

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const PACKAGES = [ 'client', 'nacos', 'nacos-naming', 'nacos-config' ];
const CLIENTS = {
  main: '@nacos-group/client',
  naming: '@nacos-group/client/naming',
  config: '@nacos-group/client/config',
};

function log(message) {
  process.stdout.write(`[package] ${message}\n`);
}

function run(command, args, options) {
  log(`${command} ${args.join(' ')}`);
  return execFileSync(command, args, Object.assign({ cwd: ROOT, stdio: 'inherit' }, options));
}

function runNode(cwd, args) {
  return execFileSync(process.execPath, args, { cwd, encoding: 'utf8' });
}

function readManifest(packageDir) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', packageDir, 'package.json'), 'utf8'));
}

function assertEngineRange(manifest) {
  const range = manifest.engines && manifest.engines.node;
  if (!range || !/^>=\d+/.test(range)) {
    throw new Error(`${manifest.name}: engines.node must declare a lower bound, got ${range}`);
  }
  const minimum = Number(range.match(/^>=(\d+)/)[1]);
  const current = Number(process.versions.node.split('.')[0]);
  if (current < minimum) {
    throw new Error(`${manifest.name}: running Node ${process.version} does not satisfy ${range}`);
  }
  return minimum;
}

function packAll(tarballDir) {
  fs.mkdirSync(tarballDir, { recursive: true });
  const tarballs = {};
  for (const packageDir of PACKAGES) {
    const manifest = readManifest(packageDir);
    run(PNPM, [ '--filter', manifest.name, 'pack', '--pack-destination', tarballDir ]);
    const prefix = manifest.name.replace(/^@/, '').replace('/', '-') + '-';
    const file = fs.readdirSync(tarballDir).find(name => name.startsWith(prefix));
    if (!file) {
      throw new Error(`pack did not produce a tarball for ${manifest.name}`);
    }
    tarballs[manifest.name] = path.join(tarballDir, file);
    log(`packed ${manifest.name} -> ${file}`);
  }
  return tarballs;
}

function installProject(projectDir, tarballs) {
  fs.mkdirSync(projectDir, { recursive: true });
  const manifest = {
    name: 'nacos-package-fixture',
    private: true,
    version: '1.0.0',
    dependencies: {},
  };
  for (const [ name, tarball ] of Object.entries(tarballs)) {
    manifest.dependencies[name] = `file:${path.relative(projectDir, tarball)}`;
  }
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify(manifest, null, 2));
  run(NPM, [ 'install', '--no-audit', '--no-fund', '--engine-strict' ], { cwd: projectDir });
}

function verifyEntries(projectDir) {
  const script = `
    const assert = require('assert');
    const main = require(${JSON.stringify(CLIENTS.main)});
    const naming = require(${JSON.stringify(CLIENTS.naming)});
    const config = require(${JSON.stringify(CLIENTS.config)});
    assert.equal(typeof naming.NacosNamingClient, 'function', 'naming entry exports NacosNamingClient');
    assert.equal(typeof config.NacosConfigClient, 'function', 'config entry exports NacosConfigClient');
    assert.equal(typeof main.NacosNamingClient, 'function', 'main entry re-exports naming');
    assert.equal(typeof main.NacosConfigClient, 'function', 'main entry re-exports config');
    assert.equal(typeof main.Instance, 'function', 'main entry exports models');
  `;
  runNode(projectDir, [ '-e', script ]);
  log('PKG-01 require entry points');
}

function verifyEsmEntries(projectDir) {
  const script = `
    const assert = require('assert');
    (async () => {
      const main = await import(${JSON.stringify(CLIENTS.main)});
      const naming = await import(${JSON.stringify(CLIENTS.naming)});
      const exported = (mod, name) => mod[name] || (mod.default && mod.default[name]);
      assert.equal(typeof exported(main, 'NacosNamingClient'), 'function');
      assert.equal(typeof exported(naming, 'NacosNamingClient'), 'function');
      assert.equal(typeof exported(main, 'NacosConfigClient'), 'function');
    })().catch(err => {
      console.error(err);
      process.exit(1);
    });
  `;
  const result = spawnSync(process.execPath, [ '-e', script ], { cwd: projectDir, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`import entry points exited with ${result.status}`);
  }
  log('PKG-01 import entry points');
}

function verifyTypes(projectDir, typescriptBin) {
  const source = path.join(projectDir, 'types.ts');
  fs.writeFileSync(source, [
    "import { NacosNamingClient as RootNaming } from '@nacos-group/client';",
    "import { NacosConfigClient as RootConfig } from '@nacos-group/client';",
    "import { NacosNamingClient } from '@nacos-group/client/naming';",
    "import { NacosConfigClient } from '@nacos-group/client/config';",
    '',
    'export type Naming = NacosNamingClient | RootNaming;',
    'export type Config = NacosConfigClient | RootConfig;',
    '',
  ].join('\n'));
  const baseArgs = [ '--noEmit', '--skipLibCheck', '--strict', 'false', '--target', 'es2022' ];
  run(process.execPath, [
    typescriptBin,
    ...baseArgs,
    '--module', 'commonjs',
    '--moduleResolution', 'node',
    'types.ts',
  ], { cwd: projectDir });
  run(process.execPath, [
    typescriptBin,
    ...baseArgs,
    '--module', 'node16',
    '--moduleResolution', 'node16',
    'types.ts',
  ], { cwd: projectDir });
  log('PKG-02 types with moduleResolution node and node16');
}

function verifyInternalPathsBlocked(projectDir) {
  const paths = [
    '@nacos-group/client/dist/config/client',
    '@nacos-group/client/dist/index',
    '@nacos-group/client/src/index',
  ];
  for (const specifier of paths) {
    const result = spawnSync(process.execPath, [ '-e', `require(${JSON.stringify(specifier)})` ], {
      cwd: projectDir,
      encoding: 'utf8',
    });
    if (result.status === 0) {
      throw new Error(`${specifier} must not be reachable through exports`);
    }
    if (!/ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_MODULE_NOT_FOUND|Cannot find module/.test(result.stderr)) {
      throw new Error(`${specifier} failed for an unexpected reason: ${result.stderr}`);
    }
  }
  log('PKG-03 internal paths blocked by exports');
}

function verifyBridges(projectDir) {
  const script = `
    const assert = require('assert');
    const client = require(${JSON.stringify(CLIENTS.main)});
    assert.equal(require('nacos').NacosNamingClient, client.NacosNamingClient, 'nacos bridge');
    assert.equal(require('nacos-naming').NacosNamingClient, client.NacosNamingClient, 'nacos-naming bridge');
    assert.equal(require('nacos-config').NacosConfigClient, client.NacosConfigClient, 'nacos-config bridge');
  `;
  runNode(projectDir, [ '-e', script ]);
  log('PKG-07 bridge packages re-export the client');
}

function verifyMissingCodec(projectDir) {
  const proto = path.join(projectDir, 'node_modules', '@nacos-group', 'sdk-proto');
  const stashed = `${proto}.disabled`;
  if (!fs.existsSync(proto)) {
    throw new Error('installed client is missing @nacos-group/sdk-proto');
  }
  fs.renameSync(proto, stashed);
  try {
    const script = `
      const assert = require('assert');
      // sdk-base reports the failed background init after the constructor throws.
      console.error = () => {};
      require(${JSON.stringify(CLIENTS.naming)});
      require(${JSON.stringify(CLIENTS.config)});
      let message = '';
      try {
        new (require(${JSON.stringify(CLIENTS.naming)}).NacosNamingClient)({
          logger: { info() {}, warn() {}, error() {} },
          serverList: '127.0.0.1:8848',
          transport: 'grpc',
        });
      } catch (err) {
        message = err && err.message;
      }
      assert(/sdk-proto failed to load/.test(message), 'constructing a gRPC client must fail at codec load: ' + message);
    `;
    runNode(projectDir, [ '-e', script ]);
  } finally {
    fs.renameSync(stashed, proto);
  }
  log('PKG-06 missing codec fails at load');
}

function verifyOldNodeRejected(tarballs) {
  if (process.env.PKG_OLD_NODE !== '1') {
    log('PKG-05 old-Node rejection skipped (set PKG_OLD_NODE=1 to run it)');
    return;
  }
  if (process.platform === 'win32') {
    log('PKG-05 old-Node rejection skipped on Windows');
    return;
  }
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-old-node-'));
  try {
    fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
      name: 'nacos-old-node-fixture',
      private: true,
      version: '1.0.0',
      dependencies: { '@nacos-group/client': `file:${tarballs['@nacos-group/client']}` },
    }, null, 2));
    const npmRoot = execFileSync('npm', [ 'root', '-g' ], { encoding: 'utf8' }).trim();
    const npmCli = path.join(npmRoot, 'npm', 'bin', 'npm-cli.js');
    if (!fs.existsSync(npmCli)) {
      throw new Error(`npm CLI not found at ${npmCli}`);
    }
    const result = spawnSync('npx', [
      '--yes',
      'node@16',
      npmCli,
      'install',
      '--engine-strict',
      '--no-audit',
      '--no-fund',
    ], { cwd: projectDir, encoding: 'utf8' });
    if (result.status === 0) {
      throw new Error('engine-strict install must fail on Node.js 16');
    }
    if (!/EBADENGINE|Unsupported engine/.test(`${result.stdout}${result.stderr}`)) {
      throw new Error(`unexpected old-Node rejection: ${result.stdout}${result.stderr}`);
    }
    log('PKG-05 engine-strict install rejected on Node.js 16');
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
}

function main() {
  assertEngineRange(readManifest('client'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-package-'));
  const tarballDir = path.join(workDir, 'tarballs');
  const projectDir = path.join(workDir, 'project');

  try {
    const tarballs = packAll(tarballDir);
    installProject(projectDir, tarballs);
    log('PKG-04 tarballs install into a clean project');

    verifyEntries(projectDir);
    verifyEsmEntries(projectDir);
    verifyTypes(projectDir, path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'));
    verifyInternalPathsBlocked(projectDir);
    verifyBridges(projectDir);
    verifyMissingCodec(projectDir);
    verifyOldNodeRejected(tarballs);
    log('package gate passed');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(err);
  process.exit(1);
}