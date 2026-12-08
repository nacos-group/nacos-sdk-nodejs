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

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, fork } from 'child_process';
import { NacosConfigClient, NacosNamingClient } from '../../../packages/client/src';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const NACOS_HOST = process.env.NACOS_HOST || '127.0.0.1';
const NACOS_PORT = process.env.NACOS_PORT || '8848';
const NACOS_USERNAME = process.env.NACOS_USERNAME || 'nacos';
const NACOS_PASSWORD = process.env.NACOS_PASSWORD || 'nacos';
const SERVER_ADDR = `${NACOS_HOST}:${NACOS_PORT}`;
const WORKER_PATH = path.join(__dirname, '../../support/isolation_worker.js');

function uniqueSuffix(): string {
  // Nacos namespace IDs allow only letters, digits, `_` and `-`.
  return `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function tempCacheDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nacos-iso-'));
}

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeout = 20000,
  interval = 100,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

function runWorker(env: Record<string, string>): Promise<{ value: string | null; ips: string[] }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = fork(WORKER_PATH, [], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let result: { value: string | null; ips: string[] } | undefined;
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('message', (message) => {
      result = message as { value: string | null; ips: string[] };
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 && result) {
        resolve(result);
      } else {
        reject(new Error(`isolation worker exited with ${code}: ${stderr}`));
      }
    });
  });
}

describe('test/integration/grpc/isolation_data.test.ts', () => {
  it('[ISO-01][ISO-04][ISO-05] keeps config and naming data isolated between namespaces', async function () {
    this.timeout(120000);
    const suffix = uniqueSuffix();
    const namespaceA = `nodejs-iso-a-${suffix}`;
    const namespaceB = `nodejs-iso-b-${suffix}`;
    const dataId = `nodejs.iso.data.${suffix}`;
    const group = 'DEFAULT_GROUP';
    const serviceName = `nodejs.iso.svc.${suffix}`;
    const cacheA = tempCacheDir();
    const cacheB = tempCacheDir();

    const configA = new NacosConfigClient({
      serverAddr: SERVER_ADDR,
      namespace: namespaceA,
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
      cacheDir: cacheA,
      logger,
    });
    const configB = new NacosConfigClient({
      serverAddr: SERVER_ADDR,
      namespace: namespaceB,
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
      cacheDir: cacheB,
      logger,
    });
    const namingA = new NacosNamingClient({
      logger,
      serverAddr: SERVER_ADDR,
      namespace: namespaceA,
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
    });
    const namingB = new NacosNamingClient({
      logger,
      serverAddr: SERVER_ADDR,
      namespace: namespaceB,
      username: NACOS_USERNAME,
      password: NACOS_PASSWORD,
    });
    for (const client of [configA, configB, namingA, namingB]) {
      client.on('error', () => {});
    }

    try {
      await Promise.all([configA.ready(), configB.ready(), namingA.ready(), namingB.ready()]);

      assert.strictEqual(await configA.publishSingle(dataId, group, 'value-a'), true);
      assert.strictEqual(await configB.publishSingle(dataId, group, 'value-b'), true);
      await waitUntil(async () => (await configA.getConfig(dataId, group)) === 'value-a');
      await waitUntil(async () => (await configB.getConfig(dataId, group)) === 'value-b');
      assert.strictEqual(await configA.getConfig(dataId, group), 'value-a');
      assert.strictEqual(await configB.getConfig(dataId, group), 'value-b');

      const updatesA: (string | null)[] = [];
      const updatesB: (string | null)[] = [];
      configA.subscribe({ dataId, group }, (value) => updatesA.push(value));
      configB.subscribe({ dataId, group }, (value) => updatesB.push(value));
      await waitUntil(() => updatesA.length > 0 && updatesB.length > 0);

      assert.strictEqual(await configA.publishSingle(dataId, group, 'value-a-2'), true);
      await waitUntil(() => updatesA.includes('value-a-2'));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert(
        !updatesB.includes('value-a-2'),
        `a namespace-A update must not reach namespace B: ${updatesB.join(', ')}`,
      );

      await namingA.registerInstance(serviceName, { ip: '10.10.0.1', port: 8080 });
      await namingB.registerInstance(serviceName, { ip: '10.10.0.2', port: 8080 });
      await waitUntil(async () => {
        const hosts = await namingA.getAllInstances(serviceName, group, '', false);
        return hosts.some((host) => host.ip === '10.10.0.1');
      });
      await waitUntil(async () => {
        const hosts = await namingB.getAllInstances(serviceName, group, '', false);
        return hosts.some((host) => host.ip === '10.10.0.2');
      });

      const hostsA = await namingA.getAllInstances(serviceName, group, '', false);
      const hostsB = await namingB.getAllInstances(serviceName, group, '', false);
      assert(hostsA.some((host) => host.ip === '10.10.0.1'));
      assert(!hostsA.some((host) => host.ip === '10.10.0.2'));
      assert(hostsB.some((host) => host.ip === '10.10.0.2'));
      assert(!hostsB.some((host) => host.ip === '10.10.0.1'));

      await configA.close();
      await namingA.close();
      assert.strictEqual(await configB.getConfig(dataId, group), 'value-b');
      const hostsBAfterClose = await namingB.getAllInstances(serviceName, group, '', false);
      assert(hostsBAfterClose.some((host) => host.ip === '10.10.0.2'));
    } finally {
      try {
        await configA.remove(dataId, group);
      } catch (_error) {
        // best-effort cleanup
      }
      try {
        await configB.remove(dataId, group);
      } catch (_error) {
        // best-effort cleanup
      }
      try {
        await namingA.deregisterInstance(serviceName, { ip: '10.10.0.1', port: 8080 });
      } catch (_error) {
        // best-effort cleanup
      }
      try {
        await namingB.deregisterInstance(serviceName, { ip: '10.10.0.2', port: 8080 });
      } catch (_error) {
        // best-effort cleanup
      }
      await configA.close();
      await configB.close();
      await namingA.close();
      await namingB.close();
      fs.rmSync(cacheA, { recursive: true, force: true });
      fs.rmSync(cacheB, { recursive: true, force: true });
    }
  });

  it('[ISO-03] keeps same-named data isolated across two independent processes', async function () {
    this.timeout(120000);
    const suffix = uniqueSuffix();
    const namespaceA = `nodejs-iso-proc-a-${suffix}`;
    const namespaceB = `nodejs-iso-proc-b-${suffix}`;
    const dataId = `nodejs.iso.proc.data.${suffix}`;
    const serviceName = `nodejs.iso.proc.svc.${suffix}`;
    const cacheA = tempCacheDir();
    const cacheB = tempCacheDir();
    const base = {
      NACOS_HOST,
      NACOS_PORT,
      NACOS_USERNAME,
      NACOS_PASSWORD,
      DATA_ID: dataId,
      SERVICE_NAME: serviceName,
    };

    try {
      const [resultA, resultB] = await Promise.all([
        runWorker({
          ...base,
          NAMESPACE: namespaceA,
          VALUE: 'value-a',
          IP: '10.20.0.1',
          CACHE_DIR: cacheA,
        }),
        runWorker({
          ...base,
          NAMESPACE: namespaceB,
          VALUE: 'value-b',
          IP: '10.20.0.2',
          CACHE_DIR: cacheB,
        }),
      ]);

      assert.strictEqual(resultA.value, 'value-a');
      assert(resultA.ips.includes('10.20.0.1'));
      assert(!resultA.ips.includes('10.20.0.2'));
      assert.strictEqual(resultB.value, 'value-b');
      assert(resultB.ips.includes('10.20.0.2'));
      assert(!resultB.ips.includes('10.20.0.1'));
    } finally {
      fs.rmSync(cacheA, { recursive: true, force: true });
      fs.rmSync(cacheB, { recursive: true, force: true });
    }
  });
});
