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
import * as mm from 'mm';
import { NamingProxy } from '../../../packages/client/src/naming/proxy';
import { Instance } from '../../../packages/client/src/naming/instance';
const { sleep } = require('mz-modules');

const logger = console;
const serviceName = 'nodejs.test.' + process.versions.node;

describe('test/naming/proxy.test.js', () => {
  afterEach(mm.restore);

  it('should ok', async function () {
    const proxy = new NamingProxy({
      logger,
      serverList: process.env.NACOS_SERVER_ADDR || '127.0.0.1',
    });
    await proxy.ready();
    const groupName = 'DEFAULT_GROUP';
    const instance = new Instance({
      ip: '1.1.1.1',
      port: 8080,
      clusterName: 'NODEJS',
      weight: 1.0,
      metadata: {},
      serviceName,
    });
    let result = await proxy.registerService(serviceName, groupName, instance);
    assert(result === 'ok');
    await sleep(1000);

    let jsonStr = await proxy.queryList(serviceName, 'NODEJS', 0, false);
    let serviceInfo = JSON.parse(jsonStr);

    assert(
      serviceInfo && (serviceInfo.dom || serviceInfo.name) === 'DEFAULT_GROUP@@' + serviceName,
    );
    assert(serviceInfo.hosts && serviceInfo.hosts.length === 1);
    assert(serviceInfo.hosts[0].ip === '1.1.1.1');
    assert(serviceInfo.hosts[0].port === 8080);

    result = await proxy.deregisterService(serviceName, instance);
    assert(result === 'ok');

    await sleep(2000);

    jsonStr = await proxy.queryList(serviceName, 'NODEJS', 0, false);
    serviceInfo = JSON.parse(jsonStr);

    assert(
      serviceInfo && (serviceInfo.dom || serviceInfo.name) === 'DEFAULT_GROUP@@' + serviceName,
    );
    assert(serviceInfo.hosts && serviceInfo.hosts.length === 0);

    await proxy.close();
  });

  it('should serverHealthy ok', async function () {
    const proxy = new NamingProxy({
      logger,
      endpoint: '127.0.0.1:8849',
      serverList: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
    });
    await proxy.ready();

    let isHealthy = await proxy.serverHealthy();
    assert(isHealthy);

    mm.http.request(/\/nacos\/v1\/ns\/operator\/metrics/, '{"status": "DOWN"}', {
      statusCode: 200,
    });

    isHealthy = await proxy.serverHealthy();
    assert(!isHealthy);

    mm.http.request(/\/nacos\/v1\/ns\/operator\/metrics/, '', {
      statusCode: 304,
    });

    isHealthy = await proxy.serverHealthy();
    assert(!isHealthy);

    mm.http.request(/\/nacos\/v1\/ns\/operator\/metrics/, '', {
      statusCode: 500,
    });

    isHealthy = await proxy.serverHealthy();
    assert(!isHealthy);

    await proxy.close();
  });

  it('should failed if no server available', async function () {
    const proxy = new NamingProxy({
      logger,
      serverList: '',
    });
    await proxy.ready();

    const isHealthy = await proxy.serverHealthy();
    assert(!isHealthy);

    await proxy.close();
  });

  it('should support naocsDomain', async function () {
    const proxy = new NamingProxy({
      logger,
      serverList: '',
    });
    await proxy.ready();
    (proxy as any).nacosDomain = process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848';

    let isHealthy = await proxy.serverHealthy();
    assert(isHealthy);

    mm.http.request(/\/nacos\/v1\/ns\/operator\/metrics/, '', {
      statusCode: 500,
    });

    isHealthy = await proxy.serverHealthy();
    assert(!isHealthy);

    await proxy.close();
  });

  it('should sendBeat ok', async () => {
    const proxy = new NamingProxy({
      logger,
      serverList: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
    });
    await proxy.ready();

    const beatInfo = {
      serviceName: 'DEFAULT_GROUP@@' + serviceName,
      ip: '1.1.1.1',
      port: 8080,
      cluster: 'NODEJS',
      weight: 1,
      metadata: {},
      scheduled: false,
    };
    let result = await proxy.sendBeat(beatInfo);
    console.log(result);
    assert(typeof result === 'number' && result > 0);

    mm.error(proxy, '_reqAPI', 'mock error');

    result = await proxy.sendBeat(beatInfo);
    assert(result === 5000);

    await proxy.close();
  });

  it('should getServiceList ok', async () => {
    const proxy = new NamingProxy({
      logger,
      serverList: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
    });
    await proxy.ready();

    let data = await proxy.getServiceList(0, 10, 'DEFAULT_GROUP');
    console.log(data);

    const groupName = 'DEFAULT_GROUP';
    const instance = new Instance({
      ip: '1.1.1.1',
      port: 8080,
      clusterName: 'NODEJS',
      weight: 1.0,
      metadata: {},
      serviceName,
    });
    let result = await proxy.registerService(serviceName, groupName, instance);
    assert(result === 'ok');
    await sleep(1000);

    data = await proxy.getServiceList(0, 10, 'DEFAULT_GROUP');
    console.log(data);

    result = await proxy.deregisterService(serviceName, instance);
    assert(result === 'ok');

    await proxy.close();
  });

  describe('endpoint', () => {
    it('should get serverList from endpoint', async () => {
      let calls = 0;
      const httpclient = {
        request: async () => {
          calls++;
          return { status: 200, data: calls === 1 ? '127.0.0.1:8848' : '127.0.0.2:8848' };
        },
      };
      // A fake clock keeps the refresh interval check deterministic in CI.
      let now = 1000000;
      mm(Date, 'now', () => now);

      const proxy = new NamingProxy({
        logger,
        endpoint: '127.0.0.1:8849',
        httpclient,
        vipSrvRefInterMillis: 5000,
      });
      await proxy.ready();

      assert((proxy as any).serverList && (proxy as any).serverList.length === 0);
      assert.deepEqual((proxy as any).serversFromEndpoint, ['127.0.0.1:8848']);
      assert((proxy as any).lastSrvRefTime === now);
      assert.strictEqual(calls, 1);

      now += 4999;
      await (proxy as any)._refreshSrvIfNeed();
      assert.strictEqual(
        calls,
        1,
        'the server list should not refresh before the interval elapses',
      );

      now += 1;
      await (proxy as any)._refreshSrvIfNeed();
      assert.strictEqual(calls, 2, 'the server list should refresh once the interval has elapsed');
      assert.deepEqual((proxy as any).serversFromEndpoint, ['127.0.0.2:8848']);
      assert((proxy as any).lastSrvRefTime === now);

      await proxy.close();
    });

    it('should not healthy', async () => {
      const proxy = new NamingProxy({
        logger,
        endpoint: '127.0.0.1:8849',
        httpclient: { request: async () => ({ status: 404, data: '' }) },
      });
      await proxy.ready();

      const isHealthy = await proxy.serverHealthy();
      assert(!isHealthy);

      await proxy.close();
    });
  });
});
