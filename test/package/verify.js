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

// Package gate: PKG-01, PKG-02, PKG-03, PKG-04, PKG-05, PKG-06, PKG-07, PKG-08.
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
const PACKAGES = ['client', 'nacos', 'nacos-naming', 'nacos-config'];
const CLIENTS = {
  main: '@nacos-group/client',
  naming: '@nacos-group/client/naming',
  config: '@nacos-group/client/config',
  bridge: 'nacos',
  namingBridge: 'nacos-naming',
  configBridge: 'nacos-config',
};

function log(message) {
  process.stdout.write(`[package] ${message}\n`);
}

function run(command, args, options) {
  log(`${command} ${args.join(' ')}`);
  return execFileSync(command, args, Object.assign({ cwd: ROOT, stdio: 'inherit' }, options));
}

function runNode(cwd, args) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `consumer failed (${result.error ? result.error.message : result.status}):\n${result.stdout || ''}${result.stderr || ''}`,
    );
  }
  // A successful consumer must exit naturally: open handles hit the timeout.
  if (result.stderr) {
    throw new Error(`consumer reported unexpected stderr:\n${result.stderr}`);
  }
  return result.stdout;
}

function configSmokeScript() {
  return `
    const { EventEmitter } = require('node:events');
    for (const { specifier, Client } of configEntries) {
      const calls = [];
      const registration = { dataId: 'package-data', group: 'PACKAGE_GROUP', unit: 'package-unit' };
      const options = { unit: 'package-unit', type: 'text' };
      const deliveries = [];
      const listener = (...args) => deliveries.push(args);
      let closed = false;
      class Worker extends EventEmitter {
        constructor() {
          super();
          // Deliberately referenced until close: missing cleanup must fail the child timeout.
          this.timer = setInterval(() => {}, 1000);
        }
        ready(callback) { process.nextTick(callback); }
        async getConfig(...args) { calls.push(['getConfig', ...args]); return 'package-content'; }
        async publishSingle(...args) { calls.push(['publishSingle', ...args]); return true; }
        async publishConfigCas(...args) { calls.push(['publishConfigCas', ...args]); return false; }
        async remove(...args) { calls.push(['remove', ...args]); return true; }
        subscribe(reg, callback) {
          calls.push(['subscribe', reg, callback]);
          callback('package-content');
        }
        unSubscribe(reg, callback) { calls.push(['unSubscribe', reg, callback]); }
        async close() { clearInterval(this.timer); closed = true; this.removeAllListeners(); }
      }
      let worker;
      const clientOptions = {
        serverAddr: '127.0.0.1:8848',
        transport: 'http',
        cluster(DataClient, clusterOptions) {
          assert.equal(typeof DataClient, 'function');
          assert.equal(typeof clusterOptions.name, 'string');
          return {
            delegate() { return this; },
            create(received) {
              assert.strictEqual(received, clientOptions);
              worker = new Worker();
              return worker;
            },
          };
        },
      };
      const client = new Client(clientOptions);
      try {
        await client.ready();
        assert.equal(await client.getConfig(registration.dataId, registration.group, options), 'package-content', specifier);
        assert.equal(await client.publishSingle(registration.dataId, registration.group, 'new-content', options), true, specifier);
        assert.equal(await client.publishConfigCas(registration.dataId, registration.group, 'cas-content', 'expected-md5', options), false, specifier);
        assert.equal(await client.remove(registration.dataId, registration.group, options), true, specifier);
        assert.strictEqual(client.subscribe(registration, listener), client);
        assert.deepStrictEqual(deliveries, [['package-content']], 'listener receives content only');
        assert.strictEqual(client.unSubscribe(registration, listener), client);
        assert.deepStrictEqual(calls, [
          ['getConfig', registration.dataId, registration.group, options],
          ['publishSingle', registration.dataId, registration.group, 'new-content', options],
          ['publishConfigCas', registration.dataId, registration.group, 'cas-content', 'expected-md5', options],
          ['remove', registration.dataId, registration.group, options],
          ['subscribe', registration, listener],
          ['unSubscribe', registration, listener],
        ], specifier + ': public methods preserve worker arguments');
        assert.strictEqual(calls[4][1], registration);
        assert.strictEqual(calls[4][2], listener);
        assert.strictEqual(calls[5][2], listener);
      } finally {
        await client.close();
      }
      assert.equal(closed, true, specifier + ': close reaches the worker');
      assert.equal(worker.eventNames().length, 0);
    }
  `;
}

function readManifest(packageDir) {
  return JSON.parse(
    fs.readFileSync(path.join(ROOT, 'packages', packageDir, 'package.json'), 'utf8'),
  );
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
    run(PNPM, ['--filter', manifest.name, 'pack', '--pack-destination', tarballDir]);
    const prefix = manifest.name.replace(/^@/, '').replace('/', '-') + '-';
    const file = fs.readdirSync(tarballDir).find((name) => name.startsWith(prefix));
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
  for (const [name, tarball] of Object.entries(tarballs)) {
    manifest.dependencies[name] = `file:${path.relative(projectDir, tarball)}`;
  }
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify(manifest, null, 2));
  run(NPM, ['install', '--no-audit', '--no-fund', '--engine-strict'], { cwd: projectDir });
}

function entryConsumerScript(esm) {
  const setup = esm
    ? "import { createRequire } from 'node:module'; const require = createRequire(process.cwd() + '/consumer.mjs');"
    : '';
  return `
    ${setup}
    const assert = require('node:assert/strict');
    (async () => {
      const specifiers = ${JSON.stringify(CLIENTS)};
      const entries = {};
      const exported = (mod, name) => mod[name] || (mod.default && mod.default[name]);
      for (const [key, specifier] of Object.entries(specifiers)) {
        entries[key] = ${esm ? 'await import(specifier)' : 'require(specifier)'};
      }
      const errorExports = [
        'NacosAuthError',
        'NacosConnectionError',
        'NacosError',
        'NacosErrorCode',
        'NacosServerError',
        'NacosTimeoutError',
        'NacosUnsupportedError',
        'NacosValidationError',
      ];
      const encryptionExports = [
        'AliyunKmsClient',
        'CipherDataKeyMissingError',
        'ConfigEncryptionError',
        'ConfigEncryptionFilter',
      ];
      const publicExports = {
        main: ['Instance', 'NacosConfigClient', 'NacosNamingClient', 'ServiceInfo', ...encryptionExports, ...errorExports],
        config: ['NacosConfigClient', ...encryptionExports],
        naming: ['Instance', 'NacosNamingClient', 'ServiceInfo'],
        bridge: ['Instance', 'NacosConfigClient', 'NacosNamingClient', 'ServiceInfo', ...encryptionExports, ...errorExports],
        configBridge: ['NacosConfigClient', ...encryptionExports],
        namingBridge: ['Instance', 'NacosNamingClient', 'ServiceInfo'],
      };
      for (const [key, expected] of Object.entries(publicExports)) {
        assert.deepStrictEqual(Object.keys(require(specifiers[key])).sort(), expected.slice().sort(), specifiers[key] + ': public exports');
        const named = Object.keys(entries[key]).filter(name => !['default', '__esModule', 'module.exports'].includes(name));
        assert.deepStrictEqual(named.sort(), expected.slice().sort(), specifiers[key] + ': named exports');
      }
      const configEntries = [];
      for (const key of ['main', 'config', 'bridge', 'configBridge']) {
        const Client = exported(entries[key], 'NacosConfigClient');
        assert.equal(typeof Client, 'function', specifiers[key]);
        assert.strictEqual(Client, exported(entries.main, 'NacosConfigClient'), specifiers[key] + ': config identity');
        assert.strictEqual(Client, require(specifiers[key]).NacosConfigClient, specifiers[key] + ': CJS/ESM config identity');
        for (const name of encryptionExports) {
          const encryptionExport = exported(entries[key], name);
          assert.equal(typeof encryptionExport, 'function', specifiers[key] + ': ' + name);
          assert.strictEqual(encryptionExport, require(specifiers[key])[name], specifiers[key] + ': CJS/ESM ' + name + ' identity');
          assert.strictEqual(encryptionExport, exported(entries.main, name), specifiers[key] + ': ' + name + ' identity');
        }
        const Filter = exported(entries[key], 'ConfigEncryptionFilter');
        const filter = new Filter();
        assert.equal(filter.name, 'config-encryption', specifiers[key] + ': filter name');
        assert.equal(filter.order, 0, specifiers[key] + ': filter order');
        filter.close();
        configEntries.push({ specifier: specifiers[key], Client });
      }
      for (const key of ['main', 'naming', 'bridge', 'namingBridge']) {
        const Client = exported(entries[key], 'NacosNamingClient');
        const Model = exported(entries[key], 'Instance');
        assert.equal(typeof Client, 'function', specifiers[key]);
        assert.strictEqual(Client, exported(entries.main, 'NacosNamingClient'), specifiers[key] + ': naming identity');
        assert.strictEqual(Client, require(specifiers[key]).NacosNamingClient, specifiers[key] + ': CJS/ESM naming identity');
        assert.strictEqual(Model, exported(entries.main, 'Instance'), specifiers[key] + ': model identity');
        assert.strictEqual(exported(entries[key], 'ServiceInfo'), exported(entries.main, 'ServiceInfo'), specifiers[key] + ': service model identity');
        const instance = new Model({ ip: '127.0.0.1', port: 8080, metadata: { fixture: 'package' } });
        assert.equal(instance.toInetAddr(), '127.0.0.1:8080');
        assert.equal(JSON.parse(instance.toString()).metadata.fixture, 'package');
        // Exercise public constructor validation without starting a real Naming connection.
        assert.throws(() => new Client({ logger: null }), { code: 'ERR_ASSERTION' });
      }
      ${configSmokeScript()}
    })().catch(err => {
      console.error(err);
      process.exitCode = 1;
    });
  `;
}

function verifyEntries(projectDir) {
  runNode(projectDir, ['-e', entryConsumerScript(false)]);
  log(
    'PKG-01/PKG-07 require all six entries: class/model identity, model calls, Naming validation, Config methods',
  );
}

function verifyEsmEntries(projectDir) {
  runNode(projectDir, ['--input-type=module', '-e', entryConsumerScript(true)]);
  log(
    'PKG-01/PKG-07 import all six entries: CJS interop identity and the same public consumer calls',
  );
  log(
    'close/exit smoke: real Config + APIClientBase over a fake cluster worker; bounded natural child exit (not real gRPC LC-07 coverage)',
  );
}

function verifyTypes(projectDir, typescriptBin) {
  const source = path.join(projectDir, 'types.ts');
  fs.writeFileSync(
    source,
    `
import * as Root from '@nacos-group/client';
import * as Naming from '@nacos-group/client/naming';
import * as Config from '@nacos-group/client/config';
import * as Bridge from 'nacos';
import * as NamingBridge from 'nacos-naming';
import * as ConfigBridge from 'nacos-config';

${['Root', 'Config', 'Bridge', 'ConfigBridge']
  .map(
    (entry) => `
export function reject${entry}Config(client: ${entry}.NacosConfigClient): void {
  // @ts-expect-error dataId and group must be strings
  client.getConfig(123, {});
  // @ts-expect-error content must be a string
  client.publishSingle('id', 'group', { invalid: true });
  // @ts-expect-error registration and listener must have their public types
  client.subscribe({ dataId: 123 }, false);
  // @ts-expect-error listeners receive configuration content, not numbers
  client.subscribe({ dataId: 'id', group: 'group' }, (content: number) => {});
  // @ts-expect-error listeners must handle confirmed deletion as null
  client.subscribe({ dataId: 'id', group: 'group' }, (content: string) => {});
  // @ts-expect-error unsubscribe requires a content listener
  client.unSubscribe({ dataId: 'id', group: 'group' }, false);
  // @ts-expect-error casMd5 must be a string
  client.publishConfigCas('id', 'group', 'content', 123);
  // @ts-expect-error options have typed fields
  client.getConfig('id', 'group', { unit: 123 });
  // @ts-expect-error constructor options have typed fields
  new ${entry}.NacosConfigClient({ serverAddr: 123 });
  // @ts-expect-error HTTP clients must implement the request contract
  new ${entry}.NacosConfigClient({ httpclient: false });
  // @ts-expect-error credential providers cannot be boolean switches
  new ${entry}.NacosConfigClient({ aliyunCredentialsProvider: false });
  // @ts-expect-error response decoders are callable
  new ${entry}.NacosConfigClient({ decodeRes: false });
  // @ts-expect-error KMS options are typed
  new ${entry}.ConfigEncryptionFilter({ kmsKeyId: 123 });
  // @ts-expect-error the KMS client must implement decrypt
  const incompleteKms: ${entry}.IKmsClient = {};
  // @ts-expect-error KMS data keys have string fields
  const invalidDataKey: ${entry}.KmsDataKey = { plaintext: 123, ciphertextBlob: 'blob' };
  // @ts-expect-error encryption errors require a retryable boolean
  const invalidError = new ${entry}.ConfigEncryptionError('failed', { retryable: 'no' });
  // @ts-expect-error missing-key errors take a dataId string
  const invalidMissing = new ${entry}.CipherDataKeyMissingError(123);
  // @ts-expect-error retryable is readonly
  invalidError.retryable = false;
  client.ready((err) => {
    // @ts-expect-error successful readiness passes null, not undefined
    if (err !== undefined) err.message;
  });
  // @ts-expect-error implementation worker constructors are protected
  client.DataClient;
  // @ts-expect-error static implementation worker constructors are protected
  ${entry}.NacosConfigClient.DataClient;
}
`,
  )
  .join('')}
${['Root', 'Naming', 'Bridge', 'NamingBridge']
  .map(
    (entry) => `
export function reject${entry}Naming(client: ${entry}.NacosNamingClient): void {
  // @ts-expect-error instances require an IP and numeric port
  client.registerInstance('service', { ip: 123, port: '8080' });
  // @ts-expect-error deregistration requires a valid instance
  client.deregisterInstance('service', false);
  // @ts-expect-error listeners receive hosts, not configuration content
  client.subscribe('service', (content: string) => {});
  // @ts-expect-error constructor options have typed fields
  new ${entry}.NacosNamingClient({ logger: console, serverList: 123 });
  // @ts-expect-error loggers implement the logging methods
  new ${entry}.NacosNamingClient({ logger: false });
  // @ts-expect-error HTTP clients must implement the request contract
  new ${entry}.NacosNamingClient({ logger: console, httpclient: false });
  // @ts-expect-error credential providers cannot be boolean switches
  new ${entry}.NacosNamingClient({ logger: console, aliyunCredentialsProvider: false });
  // @ts-expect-error discovery also requires the debug logging method
  new ${entry}.NacosNamingClient({ logger: { info() {}, warn() {}, error() {} } });
  const unsafeProvider: ${entry}.NamingCredentialsProvider = (options) => {
    // @ts-expect-error effective access-key defaults can be null
    options.ak === undefined ? '' : options.ak.toLowerCase();
    // @ts-expect-error effective secret-key defaults can be null
    options.sk === undefined ? '' : options.sk.toLowerCase();
    // @ts-expect-error effective endpoint defaults can be null
    options.endpoint === undefined ? '' : options.endpoint.toLowerCase();
    return null;
  };
}
`,
  )
  .join('')}
${Object.entries({
  Root: [
    'ClientWorker',
    'ServerListManager',
    'Snapshot',
    'HttpAgent',
    'DataClient',
    'NamingProxy',
    'GrpcNamingProxy',
    'HostReactor',
    'BeatReactor',
    'PushReceiver',
    'GrpcConnection',
    'GrpcTransportClient',
    'PayloadCodec',
    'parseServerAddress',
    'ClientOptionKeys',
  ],
  Config: [
    'ClientWorker',
    'ServerListManager',
    'Snapshot',
    'HttpAgent',
    'DataClient',
    'ClientOptionKeys',
  ],
  Naming: ['NamingProxy', 'GrpcNamingProxy', 'HostReactor', 'BeatReactor', 'PushReceiver'],
  Bridge: ['ClientWorker', 'NamingProxy', 'GrpcConnection', 'PayloadCodec'],
  ConfigBridge: ['ClientWorker', 'DataClient'],
  NamingBridge: ['NamingProxy', 'HostReactor'],
})
  .flatMap(([entry, names]) =>
    names.map(
      (name) => `// @ts-expect-error internal symbols are not public exports\n${entry}.${name};`,
    ),
  )
  .join('\n')}
${Object.entries({
  Root: [
    'BaseClient',
    'IClientWorker',
    'IServerListManager',
    'ISnapshot',
    'IConfiguration',
    'NamingTransport',
    'BeatInfo',
  ],
  Config: [
    'BaseClient',
    'IClientWorker',
    'IServerListManager',
    'ISnapshot',
    'IConfiguration',
    'API_ROUTE',
  ],
  Naming: ['NamingTransport', 'BeatInfo'],
  Bridge: ['IClientWorker', 'NamingTransport'],
  ConfigBridge: ['IClientWorker', 'ISnapshot'],
  NamingBridge: ['NamingTransport', 'BeatInfo'],
})
  .flatMap(([entry, names]) =>
    names.map(
      (name) =>
        `// @ts-expect-error internal contracts are not public types\ntype Hidden${entry}${name} = ${entry}.${name};`,
    ),
  )
  .join('\n')}

${['Root', 'Naming', 'Bridge', 'NamingBridge']
  .map(
    (entry) => `
export function consume${entry}NamingTypes(): void {
  const logger: ${entry}.NamingLogger = console;
  const provider: ${entry}.NamingCredentialsProvider = () => ({ accessKeyId: 'ak', accessKeySecret: 'sk' });
  const listener: ${entry}.NamingListener = (hosts) => { hosts.map((host) => host.ip); };
  const options: ${entry}.NacosNamingClientOptions = { logger, aliyunCredentialsProvider: provider };
  const service: ${entry}.ServiceInfo = new ${entry}.ServiceInfo({ name: 'service', hosts: [] });
  const hosts: ${entry}.Host[] = service.hosts;
}
`,
  )
  .join('')}

${['Root', 'Config', 'Bridge', 'ConfigBridge']
  .map(
    (entry) => `
export function consume${entry}ConfigTypes(): void {
  const credentials: ${entry}.ConfigCredentials = { accessKeyId: 'ak', accessKeySecret: 'sk' };
  const result: ${entry}.ConfigCredentialsResult = credentials;
  const provider: ${entry}.ConfigCredentialsProvider = (options) => result;
  const request: ${entry}.ConfigHttpRequestOptions = { method: 'GET', timeout: 1000 };
  const response: ${entry}.ConfigHttpResponse = { status: 200, data: 'content' };
  const httpclient: ${entry}.ConfigHttpClient = { request: async (url, options) => response };
  const decoder: ${entry}.ConfigResponseDecoder = (res, method, encoding) => typeof res.data === 'string' ? res.data : null;
  class Agent implements ${entry}.ConfigHttpAgent {
    constructor(options: ${entry}.ConfigHttpAgentOptions) { options.configuration.get('namespace'); }
    async request(path: string): Promise<string | null> { return 'content'; }
  }
  const asyncDecoder: ${entry}.ConfigResponseDecoder = async (res) => typeof res.data === 'string' ? res.data : null;
  const options: ${entry}.ClientOptions = { httpclient, httpAgent: Agent, decodeRes: asyncDecoder, aliyunCredentialsProvider: provider };
  const listener: ${entry}.ConfigListener = (content) => { if (content !== null) content.toUpperCase(); };
}

export function consume${entry}EncryptionTypes(): void {
  const dataKey: ${entry}.KmsDataKey = { plaintext: 'plaintext-base64', ciphertextBlob: 'encrypted-key' };
  const metadata: ${entry}.KmsKeyMetadata = { arn: 'acs:kms:region:account:key/id', keyId: 'id' };
  const description: ${entry}.KmsKeyDescription = { keyMetadata: metadata };
  const kms: ${entry}.IKmsClient = {
    async encrypt(plaintext, keyId) { return keyId ? plaintext : plaintext; },
    async generateDataKey(keyId, keySpec) { return keySpec ? dataKey : dataKey; },
    async decrypt(ciphertextBlob, options?: ${entry}.KmsCallOptions) {
      if (options?.signal?.aborted) { throw new Error(ciphertextBlob); }
      return ciphertextBlob;
    },
    async describeKey(keyId) { return keyId ? description : description; },
    async setDeletionProtection(keyId, keyMetadata) { if (keyId && keyMetadata) return; },
    close() {},
  };
  const factory: ${entry}.KmsClientFactory = (options) => options.kmsKeyId ? kms : kms;
  const options: ${entry}.ConfigEncryptionFilterOptions = {
    kmsClient: kms,
    kmsClientFactory: factory,
    kmsKeyId: 'alias/acs/mse',
    kmsEndpoint: 'kms.cn-hangzhou.aliyuncs.com',
    kmsRegionId: 'cn-hangzhou',
    kmsCaFileContent: 'ca',
    kmsCaFilePath: '/tmp/ca.pem',
    kmsClientKeyContent: 'client-key',
    kmsClientKeyFilePath: '/tmp/client-key.pem',
    kmsPassword: 'password',
  };
  const filter: ${entry}.ConfigFilter = new ${entry}.ConfigEncryptionFilter(options);
  const error: ${entry}.ConfigEncryptionError = new ${entry}.ConfigEncryptionError('failed', { retryable: false, cause: new Error('cause') });
  const retryable: boolean = error.retryable;
  const missing: ${entry}.CipherDataKeyMissingError = new ${entry}.CipherDataKeyMissingError('cipher-data');
  const aliyun: ${entry}.AliyunKmsClient = new ${entry}.AliyunKmsClient({ kmsKeyId: 'alias/acs/mse' });
  const closeResult: void | Promise<void> | undefined = aliyun.close?.();
}
`,
  )
  .join('')}

export async function consume(): Promise<void> {
  const logger = { debug(message: string): void {}, info(message: string): void {}, warn(message: string): void {}, error(message: string): void {} };
  const namingOptions: Naming.NacosNamingClientOptions = {
    logger, serverList: ['127.0.0.1:8848'], namespace: 'public', transport: 'grpc',
  };
  const configOptions: Config.ClientOptions = {
    serverAddr: '127.0.0.1:8848', namespace: 'public', transport: 'http', requestTimeout: 1000,
  };
  const namingClients: Root.NacosNamingClient[] = [
    new Root.NacosNamingClient(namingOptions),
    new Naming.NacosNamingClient(namingOptions),
    new Bridge.NacosNamingClient(namingOptions),
    new NamingBridge.NacosNamingClient(namingOptions),
  ];
  const configClients: Root.NacosConfigClient[] = [
    new Root.NacosConfigClient(configOptions),
    new Config.NacosConfigClient(configOptions),
    new Bridge.NacosConfigClient(configOptions),
    new ConfigBridge.NacosConfigClient(configOptions),
  ];
  const models: Root.Instance[] = [
    new Root.Instance({ ip: '127.0.0.1', port: 8080 }),
    new Naming.Instance({ ip: '127.0.0.1', port: 8080 }),
    new Bridge.Instance({ ip: '127.0.0.1', port: 8080 }),
    new NamingBridge.Instance({ ip: '127.0.0.1', port: 8080 }),
  ];
  const instance: Root.Instance = models[0];
  const address: string = instance.toInetAddr();
  const namingInfo: Naming.SubscribeInfo = { serviceName: address, groupName: 'PACKAGE_GROUP' };
  const namingListener = (hosts: Naming.Host[]): void => { hosts.map((host: Naming.Host): string => host.ip); };
  for (const client of namingClients) {
    try {
      await client.ready();
      const registered: void = await client.registerInstance('package-service', instance, 'PACKAGE_GROUP');
      const hosts: Naming.Host[] = await client.getAllInstances('package-service', 'PACKAGE_GROUP', '', false);
      const selected: Naming.Host[] = await client.selectInstances('package-service', 'PACKAGE_GROUP', '', true, false);
      const host: Naming.Host | null = await client.selectOneHealthyInstance('package-service', 'PACKAGE_GROUP', '', false);
      const status: string = await client.getServerStatus();
      client.subscribe(namingInfo, namingListener);
      client.unSubscribe(namingInfo, namingListener);
      const deregistered: void = await client.deregisterInstance('package-service', instance, 'PACKAGE_GROUP');
    } finally {
      await client.close();
    }
  }
  const registration: Config.CommonInputOptions = { dataId: 'package-data', group: 'PACKAGE_GROUP' };
  const unitOptions: Config.UnitOptions = { unit: 'package-unit', type: 'text' };
  const configListener = (content: string | null): void => { if (content !== null) content.toUpperCase(); };
  for (const client of configClients) {
    try {
      await client.ready();
      client.ready((err: Error | null) => { if (err !== null) err.message; });
      const ready: boolean = client.isReady;
      const leader: boolean | undefined = client.isClusterClientLeader;
      const event: Promise<unknown> = client.await('data');
      const first: Promise<{ event: string; args: unknown[] }> = client.awaitFirst(['data', 'error']);
      const content: string | null = await client.getConfig('package-data', 'PACKAGE_GROUP', unitOptions);
      const published: boolean = await client.publishSingle('package-data', 'PACKAGE_GROUP', 'content', unitOptions);
      await client.publishSingle('package-data', 'PACKAGE_GROUP', 'content');
      await client.publishSingle('package-data', 'PACKAGE_GROUP', 'content', { unit: 'package-unit' });
      await client.publishSingle('package-data', 'PACKAGE_GROUP', 'content', { type: 'json' });
      const cas: boolean = await client.publishConfigCas('package-data', 'PACKAGE_GROUP', 'content', 'md5', unitOptions);
      const removed: boolean = await client.remove('package-data', 'PACKAGE_GROUP', unitOptions);
      const subscribed: Root.NacosConfigClient = client.subscribe(registration, configListener);
      const unsubscribed: Root.NacosConfigClient = client.unSubscribe(registration, configListener);
    } finally {
      await client.close();
    }
  }
}
`,
  );
  const baseArgs = [
    '--noEmit',
    '--skipLibCheck',
    'false',
    '--strict',
    'true',
    '--target',
    'es2022',
  ];
  const failures = [];
  for (const [module, resolution] of [
    ['commonjs', 'node'],
    ['node16', 'node16'],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        typescriptBin,
        ...baseArgs,
        '--module',
        module,
        '--moduleResolution',
        resolution,
        'types.ts',
      ],
      { cwd: projectDir, encoding: 'utf8', timeout: 30000 },
    );
    if (result.error || result.status !== 0) {
      failures.push(
        `${resolution}: ${result.error ? result.error.message : ''}\n${result.stdout || ''}${result.stderr || ''}`,
      );
    }
  }
  if (failures.length) {
    throw new Error(
      `PKG-02 strict consumer/declaration failures (no skipLibCheck fallback):\n${failures.join('\n')}`,
    );
  }
  log(
    'PKG-02 strict types, skipLibCheck=false: constructors, methods, listeners and models through all six entries (node/node16)',
  );
}

function verifyInternalPathsBlocked(projectDir) {
  const paths = [
    '@nacos-group/client/dist/config/client',
    '@nacos-group/client/dist/index',
    '@nacos-group/client/src/index',
  ];
  for (const specifier of paths) {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(specifier)})`], {
      cwd: projectDir,
      encoding: 'utf8',
    });
    if (result.status === 0) {
      throw new Error(`${specifier} must not be reachable through exports`);
    }
    if (
      !/ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_MODULE_NOT_FOUND|Cannot find module/.test(result.stderr)
    ) {
      throw new Error(`${specifier} failed for an unexpected reason: ${result.stderr}`);
    }
  }
  log('PKG-03 internal paths blocked by exports');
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
      const assert = require('node:assert/strict');
      const reportError = console.error;
      let duplicateInitSeen = false;
      let duplicateFooterPending = false;
      // sdk-base schedules Naming._init even when codec construction throws.
      // Suppress only that known secondary notification, never unrelated errors.
      console.error = (...args) => {
        if (!duplicateInitSeen && args.length === 7 &&
            args[0] === '\\n[%s][pid: %s][%s] %s: %s \\nError Stack:\\n  %s' &&
            args[3] === 'NacosNamingClient' && args[4] === 'TypeError' &&
            args[5] === "Cannot read properties of undefined (reading 'ready')" &&
            /NacosNamingClient\\._init/.test(args[6])) {
          duplicateInitSeen = true;
          duplicateFooterPending = true;
          return;
        }
        if (args.length === 0 && duplicateFooterPending) {
          duplicateFooterPending = false;
          return;
        }
        reportError(...args);
        process.exitCode = 1;
      };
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
    runNode(projectDir, ['-e', script]);
  } finally {
    fs.renameSync(stashed, proto);
  }
  log('PKG-06 missing codec fails at load');
}

function verifyMissingEncryptionDependency(projectDir) {
  const script = `
    const assert = require('node:assert/strict');
    assert.throws(
      () => require.resolve('@alicloud/kms20160120', { paths: [process.cwd()] }),
      (err) => err && (err.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(err.message)),
    );
    for (const specifier of ${JSON.stringify(Object.values(CLIENTS))}) {
      require(specifier);
    }
    const config = require(${JSON.stringify(CLIENTS.config)});
    const filter = new config.ConfigEncryptionFilter();
    assert.equal(filter.name, 'config-encryption');
    assert.equal(filter.order, 0);
    filter.close();
    const kms = new config.AliyunKmsClient({
      accessKey: 'ak-package',
      secretKey: 'sk-package',
      kmsRegionId: 'cn-hangzhou',
    });
    const encryption = new config.ConfigEncryptionFilter({ kmsClient: kms });
    const ctx = {
      dataId: 'cipher-direct-package',
      group: 'DEFAULT_GROUP',
      namespace: 'public',
      source: 'server',
      content: 'opaque-kms-ciphertext',
      signal: new AbortController().signal,
    };
    (async () => {
      try {
        await assert.rejects(
          () => encryption.onResponse(ctx),
          (err) => {
            assert(err instanceof config.ConfigEncryptionError);
            assert.equal(err.retryable, false);
            assert(err.message.includes('@alicloud/kms20160120'));
            return true;
          },
        );
      } finally {
        encryption.close();
      }
    })().catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
  `;
  runNode(projectDir, ['-e', script]);
  log(
    'PKG-08 no @alicloud/kms20160120 installed: all entries load, the filter is inert until used, and non-encryption config smoke passes',
  );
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
    fs.writeFileSync(
      path.join(projectDir, 'package.json'),
      JSON.stringify(
        {
          name: 'nacos-old-node-fixture',
          private: true,
          version: '1.0.0',
          dependencies: { '@nacos-group/client': `file:${tarballs['@nacos-group/client']}` },
        },
        null,
        2,
      ),
    );
    const toolingDir = path.join(projectDir, 'tooling');
    fs.mkdirSync(toolingDir);
    fs.writeFileSync(path.join(toolingDir, 'package.json'), JSON.stringify({ private: true }));
    // Current npm only bootstraps the fixture; Node 16 executes its own compatible CLI.
    run(NPM, ['install', 'npm@8.19.4', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: toolingDir,
    });
    const npmCli = path.join(toolingDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const node16Args = ['--yes', '--package=node@16.20.2', 'node'];
    const versions = execFileSync(
      npx,
      [
        ...node16Args,
        '-e',
        `console.log(process.version); console.log(require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(npmCli)}, '--version'], { encoding: 'utf8' }).trim());`,
      ],
      { cwd: projectDir, encoding: 'utf8', timeout: 120000 },
    ).trim();
    if (versions !== 'v16.20.2\n8.19.4') {
      throw new Error(`old-Node fixture used unexpected Node/npm versions: ${versions}`);
    }
    const result = spawnSync(
      npx,
      [...node16Args, npmCli, 'install', '--engine-strict', '--no-audit', '--no-fund', '--json'],
      { cwd: projectDir, encoding: 'utf8', timeout: 120000 },
    );
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    const manifest = readManifest('client');
    if (result.error || result.status === null || result.status === 0) {
      throw new Error(
        `engine-strict tarball install must fail on Node 16/npm 8: ${result.error || output}`,
      );
    }
    if (!/EBADENGINE/.test(output) || !output.includes(`${manifest.name}@${manifest.version}`)) {
      throw new Error(
        `expected rejection of the installed client tarball, not npm or another dependency: ${output}`,
      );
    }
    log(
      'PKG-05 actual client tarball rejected by engine-strict on Node 16.20.2 using compatible npm 8.19.4',
    );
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

    verifyTypes(projectDir, path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'));
    verifyEntries(projectDir);
    verifyEsmEntries(projectDir);
    verifyInternalPathsBlocked(projectDir);
    verifyMissingCodec(projectDir);
    verifyMissingEncryptionDependency(projectDir);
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
