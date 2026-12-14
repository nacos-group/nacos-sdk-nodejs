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

// Identity coverage against Nacos 3.3 with auth enabled. The admin identity creates
// throwaway users/roles/permissions through the v3 console API; every fixture is removed
// on a best-effort basis so a cleanup failure never fails the test itself.

import * as assert from 'assert';
import * as crypto from 'crypto';
import { NacosConfigClient } from '../../../packages/client/src';
import { NacosNamingClient } from '../../../packages/client/src/naming/client';
import { NacosAuthError } from '../../../packages/client/src/common/errors';

const httpclient = require('urllib');

const logger = console;
const NACOS_HOST = process.env.NACOS_HOST || '127.0.0.1';
const NACOS_PORT = process.env.NACOS_PORT || '8848';
const NACOS_USERNAME = process.env.NACOS_USERNAME || 'nacos';
const NACOS_PASSWORD = process.env.NACOS_PASSWORD || 'nacos';
const NACOS_ADMIN_URL =
  process.env.NACOS_ADMIN_URL || `http://${NACOS_HOST}:${process.env.NACOS_CONSOLE_PORT || '8080'}`;

const SERVER_ADDR = `${NACOS_HOST}:${NACOS_PORT}`;
const GROUP = 'DEFAULT_GROUP';
const NAMESPACE = 'public';

function uniqueName(prefix: string): string {
  return `nodejs.${prefix}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
}

let adminToken: string;

async function adminLogin(): Promise<string> {
  const response = await httpclient.request(`${NACOS_ADMIN_URL}/v3/auth/user/login`, {
    method: 'POST',
    data: `username=${encodeURIComponent(NACOS_USERNAME)}&password=${encodeURIComponent(NACOS_PASSWORD)}`,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    dataType: 'json',
    timeout: 10000,
  });
  const token = response.data && response.data.accessToken;
  assert(
    response.status < 400 && typeof token === 'string' && token.length > 0,
    `admin login failed with HTTP ${response.status}: ${JSON.stringify(response.data)}`,
  );
  return token;
}

async function adminRequest(
  method: 'POST' | 'DELETE',
  path: string,
  params: Record<string, string>,
): Promise<void> {
  const query = new URLSearchParams({ ...params, accessToken: adminToken });
  const response = await httpclient.request(`${NACOS_ADMIN_URL}${path}?${query.toString()}`, {
    method,
    dataType: 'json',
    timeout: 10000,
  });
  if (response.status >= 400) {
    throw new Error(
      `admin ${path} failed with HTTP ${response.status}: ${JSON.stringify(response.data)}`,
    );
  }
}

async function safeAdminRequest(
  method: 'POST' | 'DELETE',
  path: string,
  params: Record<string, string>,
): Promise<void> {
  try {
    await adminRequest(method, path, params);
  } catch (_error) {
    // Best-effort cleanup: a leftover fixture must not fail the suite.
  }
}

function configClient(username?: string, password?: string): NacosConfigClient {
  const client = new NacosConfigClient({
    serverAddr: SERVER_ADDR,
    namespace: '',
    ...(username ? { username, password } : {}),
    logger,
  });
  return client;
}

async function namingClient(username?: string, password?: string): Promise<NacosNamingClient> {
  const client = new NacosNamingClient({
    serverList: SERVER_ADDR,
    ...(username ? { username, password } : {}),
    logger,
  });
  client.on('error', () => {
    /* the rejection is asserted through the public API */
  });
  await client.ready();
  return client;
}

async function closeQuietly(client: { close(): void | Promise<void> } | undefined): Promise<void> {
  if (!client) return;
  try {
    await client.close();
  } catch (_error) {
    // best-effort cleanup
  }
}

async function waitUntil(
  check: () => Promise<boolean>,
  timeout = 15000,
  interval = 200,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

describe('test/integration/grpc/auth_identities.test.ts', () => {
  before(async function () {
    this.timeout(30000);
    adminToken = await adminLogin();
  });

  it('[AUTH-05] rejects anonymous config and naming reads and writes with NacosAuthError', async function () {
    this.timeout(60000);
    const dataId = uniqueName('anon.config');
    const serviceName = uniqueName('anon.service');
    let config: NacosConfigClient | undefined;
    let naming: NacosNamingClient | undefined;
    try {
      config = configClient();
      await config.ready();
      await assert.rejects(
        () => config!.getConfig(dataId, GROUP),
        (error: unknown) => error instanceof NacosAuthError,
        'an anonymous read must not resolve empty data',
      );
      await assert.rejects(
        () => config!.publishSingle(dataId, GROUP, 'anonymous-write'),
        (error: unknown) => error instanceof NacosAuthError,
      );

      naming = await namingClient();
      await assert.rejects(
        () => naming!.getAllInstances(serviceName),
        (error: unknown) => error instanceof NacosAuthError,
        'an anonymous discovery must not resolve an empty snapshot',
      );
      await assert.rejects(
        () => naming!.registerInstance(serviceName, { ip: '10.0.99.1', port: 8848 }),
        (error: unknown) => error instanceof NacosAuthError,
      );
    } finally {
      await closeQuietly(config);
      await closeQuietly(naming);
    }
  });

  it('[AUTH-06] rejects reads and writes from an identity without permissions', async function () {
    this.timeout(60000);
    const username = uniqueName('no.permission');
    const password = `Nodejs-${crypto.randomBytes(6).toString('hex')}`;
    const dataId = uniqueName('no-permission.config');
    const serviceName = uniqueName('no-permission.service');
    let config: NacosConfigClient | undefined;
    let naming: NacosNamingClient | undefined;
    await adminRequest('POST', '/v3/auth/user', { username, password });
    try {
      config = configClient(username, password);
      await config.ready();
      await assert.rejects(
        () => config!.getConfig(dataId, GROUP),
        (error: unknown) => error instanceof NacosAuthError,
      );
      await assert.rejects(
        () => config!.publishSingle(dataId, GROUP, 'no-permission-write'),
        (error: unknown) => error instanceof NacosAuthError,
      );

      naming = await namingClient(username, password);
      await assert.rejects(
        () => naming!.getAllInstances(serviceName),
        (error: unknown) => error instanceof NacosAuthError,
      );
      await assert.rejects(
        () => naming!.registerInstance(serviceName, { ip: '10.0.99.2', port: 8848 }),
        (error: unknown) => error instanceof NacosAuthError,
      );
    } finally {
      await closeQuietly(config);
      await closeQuietly(naming);
      await safeAdminRequest('DELETE', '/v3/auth/user', { username });
    }
  });

  it('[AUTH-07] lets a read-only identity read but rejects its writes', async function () {
    this.timeout(60000);
    const username = uniqueName('read.only');
    const password = `Nodejs-${crypto.randomBytes(6).toString('hex')}`;
    const role = uniqueName('reader');
    const dataId = uniqueName('read-only.config');
    const serviceName = uniqueName('read-only.service');
    const configResource = `${NAMESPACE}:${GROUP}:config/${dataId}`;
    const namingResource = `${NAMESPACE}:${GROUP}:naming/${serviceName}`;
    let adminConfig: NacosConfigClient | undefined;
    let adminNaming: NacosNamingClient | undefined;
    let readerConfig: NacosConfigClient | undefined;
    let readerNaming: NacosNamingClient | undefined;
    let instanceRegistered = false;
    await adminRequest('POST', '/v3/auth/user', { username, password });
    await adminRequest('POST', '/v3/auth/role', { role, username });
    await adminRequest('POST', '/v3/auth/permission', {
      role,
      resource: configResource,
      action: 'r',
    });
    await adminRequest('POST', '/v3/auth/permission', {
      role,
      resource: namingResource,
      action: 'r',
    });
    try {
      adminConfig = configClient(NACOS_USERNAME, NACOS_PASSWORD);
      await adminConfig.ready();
      assert.strictEqual(await adminConfig.publishSingle(dataId, GROUP, 'read-only-value'), true);

      adminNaming = await namingClient(NACOS_USERNAME, NACOS_PASSWORD);
      await adminNaming.registerInstance(serviceName, { ip: '10.0.99.3', port: 8848 });
      instanceRegistered = true;

      readerConfig = configClient(username, password);
      await readerConfig.ready();
      assert.strictEqual(await readerConfig.getConfig(dataId, GROUP), 'read-only-value');
      await assert.rejects(
        () => readerConfig!.publishSingle(dataId, GROUP, 'read-only-write'),
        (error: unknown) => error instanceof NacosAuthError,
      );

      readerNaming = await namingClient(username, password);
      await waitUntil(async () =>
        (await readerNaming!.getAllInstances(serviceName)).some((host) => host.ip === '10.0.99.3'),
      );
      await assert.rejects(
        () => readerNaming!.registerInstance(serviceName, { ip: '10.0.99.4', port: 8848 }),
        (error: unknown) => error instanceof NacosAuthError,
      );
    } finally {
      await closeQuietly(readerConfig);
      await closeQuietly(readerNaming);
      if (instanceRegistered && adminNaming) {
        try {
          await adminNaming.deregisterInstance(serviceName, { ip: '10.0.99.3', port: 8848 });
        } catch (_error) {
          // best-effort cleanup
        }
      }
      await closeQuietly(adminNaming);
      if (adminConfig) {
        try {
          await adminConfig.remove(dataId, GROUP);
        } catch (_error) {
          // best-effort cleanup
        }
      }
      await closeQuietly(adminConfig);
      await safeAdminRequest('DELETE', '/v3/auth/permission', {
        role,
        resource: configResource,
        action: 'r',
      });
      await safeAdminRequest('DELETE', '/v3/auth/permission', {
        role,
        resource: namingResource,
        action: 'r',
      });
      await safeAdminRequest('DELETE', '/v3/auth/role', { role, username });
      await safeAdminRequest('DELETE', '/v3/auth/user', { username });
    }
  });
});
