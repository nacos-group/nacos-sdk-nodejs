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

import { ClientWorker, ServerListManager, Snapshot } from '../../../packages/client/src/config';
import * as fs from 'fs';
import * as path from 'path';
import { HttpAgent } from '../../../packages/client/src/config/http_agent';
import { createDefaultConfiguration } from '../../support/config';
import * as mm from 'mm';
import * as assert from 'assert';

const pedding = require('pedding');
const httpclient = require('urllib');
const { rimraf, sleep } = require('mz-modules');
const cacheDir = path.join(__dirname, '.cache');

function getClient(configuration) {
  return new ClientWorker({
    configuration
  });
}

async function waitUntil(check: () => Promise<boolean> | boolean, timeout = 15000, interval = 200): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout}ms`);
}

describe('test/client_worker.test.ts', () => {

  describe('test features in direct mode', () => {

    const defaultOptions = {
      serverAddr: process.env.NACOS_SERVER_ADDR || '127.0.0.1:8848',
      namespace: '',
      cacheDir
    };

    const configuration = createDefaultConfiguration(defaultOptions);
    const snapshot = new Snapshot({ configuration });
    const serverMgr = new ServerListManager({ configuration });
    const httpAgent = new HttpAgent({ configuration });
    configuration.merge({
      snapshot,
      serverMgr,
      httpAgent,
    });

    let client: ClientWorker;

    before(async () => {
      client = getClient(configuration);
      await client.publishSingle('com.taobao.hsf.redis', 'DEFAULT_GROUP', '10.123.32.1:8080');
      await sleep(1000);
      await client.ready();
    });
    afterEach(mm.restore);

    after(async () => {
      client.close();
      await client.remove('com.taobao.hsf.redis', 'DEFAULT_GROUP');
      await client.remove('test-dataId-encoding', 'test-group');
      await rimraf(cacheDir);
    });

    it('should subscribe mutli times ok', async () => {
      const reg = {
        dataId: 'com.taobao.hsf.redis',
        group: 'DEFAULT_GROUP',
      };

      client.subscribe(reg, val => {
        client.emit('redis_address_1', val);
      });
      let val = await client.await('redis_address_1');
      assert(val && /^\d+\.\d+\.\d+\.\d+:\d+$/.test(val));

      client.subscribe(reg, val => {
        client.emit('redis_address_2', val);
      });
      val = await client.await('redis_address_2');
      assert(val && /^\d+\.\d+\.\d+\.\d+:\d+$/.test(val));
      client.unSubscribe(reg);
    });

    it('should getConfig from nacos server', async () => {
      const content = await client.getConfig('com.taobao.hsf.redis', 'DEFAULT_GROUP');
      assert(/^\d+\.\d+\.\d+\.\d+:\d+$/.test(content));
    });

    it('should not emit duplicate', async () => {
      let count = 0;
      const client = getClient(configuration);
      await client.ready();
      client.subscribe({ dataId: 'com.ali.unit.routerule', group: 'DEFAULT_GROUP' }, () => count++);
      client.subscribe({ dataId: 'com.ali.unit.forbiddenuserrule', group: 'DEFAULT_GROUP' }, () => count++);
      client.subscribe({ dataId: 'com.ali.unit.apprule', group: 'DEFAULT_GROUP' }, () => count++);
      client.subscribe({ dataId: 'tangram_page_publish', group: 'tangram' }, () => count++);
      await sleep(5000);
      assert(count === 4);
      client.close();
    });

    it('should ready', done => {
      done = pedding(3, done);
      client.ready(done);
      client.ready(done);
      client.ready(() => {
        client.ready(done);
      });
    });

    it('should subscribe a not exists config', done => {
      client.subscribe({
        dataId: 'config-not-exists',
        group: 'DEFAULT_GROUP',
      }, content => {
        assert(!content);
        client.unSubscribe({
          dataId: 'config-not-exists',
          group: 'DEFAULT_GROUP',
        });
        done();
      });
    });

    it('should getConfig from nacos server before init', async () => {
      const client = getClient(configuration);
      await client.publishSingle('com.taobao.hsf.redis', 'testGroup', '10.123.32.1:8080');
      await sleep(1000);
      const content = await client.getConfig('com.taobao.hsf.redis', 'testGroup');
      assert(/^\d+\.\d+\.\d+\.\d+:\d+$/.test(content));
      await client.remove('com.taobao.hsf.redis', 'testGroup');
      client.close();
    });

    it('should publishSingle ok', async () => {
      let isSuccess = await client.publishSingle('test-dataId', 'test-group', 'test-content');
      assert(isSuccess);

      await waitUntil(async () => (await client.getConfig('test-dataId', 'test-group')) === 'test-content');

      isSuccess = await client.publishSingle('test-dataId-unicode', 'test-group', 'tj');
      assert(isSuccess);

      await waitUntil(async () => (await client.getConfig('test-dataId-unicode', 'test-group')) === 'tj');
    });

    it('should test publish encoding content', async () => {
      await client.publishSingle('test-dataId-encoding', 'test-group', '你好');
      let data = '';

      client.subscribe({
        dataId: 'test-dataId-encoding',
        group: 'test-group',
      }, (content) => {
        data = content;
      });

      await waitUntil(() => data === '你好');
      await client.publishSingle('test-dataId-encoding', 'test-group', '你好啊');
      await waitUntil(() => data === '你好啊');
      client.unSubscribe({ dataId: 'test-dataId-encoding', group: 'test-group' });
    });

    it('should remove config from nacos server', async () => {
      const dataId = 'test-dataId2-' + process.pid + '-' + Date.now();
      let isSuccess = await client.publishSingle(dataId, 'test-group', 'test-content');
      assert(isSuccess === true);

      await waitUntil(async () => (await client.getConfig(dataId, 'test-group')) === 'test-content');
      isSuccess = await client.remove(dataId, 'test-group');
      assert(isSuccess === true);

      await waitUntil(async () => !(await client.getConfig(dataId, 'test-group')));
    });

  });

});
