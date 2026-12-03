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
import { ServerListManager } from '../../../packages/client/src/config/server_list_mgr';
import { createDefaultConfiguration } from '../../support/config';

const fs = require('mz/fs');
const path = require('path');
import * as http from 'http';
const mm = require('mm');
import * as assert from 'assert';
const pedding = require('pedding');
const httpclient = require('urllib');
const { rimraf, sleep } = require('mz-modules');

describe('test/server_list_mgr.test.ts', () => {
  const cacheDir = path.join(__dirname, '.cache');

  describe('find server addresss list by server', () => {
    let serverManager: ServerListManager;
    let addressServer: any;

    before(async () => {
      // The address server protocol is a plain newline-separated host list;
      // serve it locally so the test does not depend on an external endpoint.
      addressServer = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/plain');
        res.end('10.0.0.1\n10.0.0.2\n10.0.0.3\n');
      });
      await new Promise<void>((resolve) => addressServer.listen(0, '127.0.0.1', () => resolve()));
      const { port } = addressServer.address() as any;

      const configuration = createDefaultConfiguration({
        appName: 'test',
        endpoint: `127.0.0.1:${port}`,
        namespace: 'testing',
        httpclient,
        ssl: false,
        cacheDir,
      });
      serverManager = new ServerListManager({ configuration });
      await serverManager.ready();
    });

    afterEach(mm.restore);

    after(async () => {
      serverManager.close();
      await new Promise<void>((resolve) => addressServer.close(() => resolve()));
      await rimraf(cacheDir);
      await sleep(4000);
    });

    it('should ready', (done) => {
      done = pedding(3, done);
      serverManager.ready(done);
      serverManager.ready(done);
      serverManager.ready(() => serverManager.ready(done));
    });

    describe('getCurrentServerAddr()', () => {
      it('should got nacos server list data', async () => {
        let host = await serverManager.getCurrentServerAddr();
        assert(host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
        host = await serverManager.getCurrentServerAddr();
        assert(host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
      });

      it('should traverse all diamond server list data', async () => {
        // First call initializes currentServerAddrMap and serverListCache.
        const start = await serverManager.getCurrentServerAddr();
        assert(start);
        const cacheData = serverManager.getServerInCache();
        assert(cacheData && cacheData.hosts && cacheData.hosts.length > 0);
        const total = cacheData.hosts.length;
        // Drive rotation explicitly via updateCurrentServer. Every one of
        // the first `total - 1` rotations must return a host that has not
        // been seen yet; otherwise the round-robin pointer is not really
        // advancing and the test must fail.
        const seen = new Set<string>();
        seen.add(start);
        let host = start;
        for (let i = 0; i < total - 1; i++) {
          await serverManager.updateCurrentServer();
          const nextHost = await serverManager.getCurrentServerAddr();
          assert(nextHost);
          host = nextHost;
          assert(!seen.has(host), `rotation revisited ${host} before covering all hosts`);
          seen.add(host);
        }
        // After visiting every host exactly once, one more rotation must
        // wrap back to the starting host.
        await serverManager.updateCurrentServer();
        const wrappedHost = await serverManager.getCurrentServerAddr();
        assert(wrappedHost);
        host = wrappedHost;
        assert(seen.size === total);
        assert(host === start);
      });

      it('should return null when server list return empty', async () => {
        mm.data(serverManager, 'fetchServerList', null);
        mm(serverManager, 'serverListCache', new Map());
        mm(serverManager, 'currentServerAddrMap', new Map());
        const result = await serverManager.getCurrentServerAddr();
        assert(result == null);
      });
    });

    describe('fetchServerList(unit)', () => {
      it('should use CURRENT_UNIT if unit not providered', async () => {
        const data = await serverManager.fetchServerList();
        assert(data && Array.isArray(data.hosts));
        assert(data.index < data.hosts.length && data.index >= 0);
      });

      it('should empty server list', async () => {
        mm.http.request(/nacos/, Buffer.alloc(0), {});
        mm.data(serverManager.snapshot, 'get', null);
        let data = await serverManager.fetchServerList();
        assert(!data);

        mm.data(serverManager.httpclient, 'request', { status: 500 });
        data = await serverManager.fetchServerList();
        assert(!data);

        mm.restore();
        mm.data(serverManager, 'request', null);
        // mm.data(serverManager.snapshot, 'get', '{');
        const key = serverManager.formatKey('CURRENT_UNIT');
        await serverManager.snapshot.save(key, '{');
        let cache = await serverManager.snapshot.get(key);
        assert(cache === '{');
        data = await serverManager.fetchServerList();
        cache = await serverManager.snapshot.get(key);
        assert(!cache);
        assert(!data);
      });

      it('should get server list of certain unit', async () => {
        const currentUnit = await serverManager.getCurrentUnit();
        const data = await serverManager.fetchServerList(currentUnit);
        assert(data && Array.isArray(data.hosts));
        assert(data.index < data.hosts.length && data.index >= 0);
      });
    });

    describe('snapshot', () => {
      it('should save diamond server list ok', async () => {
        const host = await serverManager.getCurrentServerAddr();
        assert(host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
        const isExist = await fs.exists(
          path.join(cacheDir, 'snapshot', 'server_list', 'CURRENT_UNIT'),
        );
        assert(isExist);
      });

      it('should get diamond server list ok when request error', async () => {
        let host = await serverManager.getCurrentServerAddr();
        assert(host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
        mm(serverManager, 'serverListCache', new Map());
        mm.data(serverManager, 'request', null);
        host = await serverManager.getCurrentServerAddr();
        assert(host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
      });
    });

    describe('_syncServers', () => {
      it('should auto _syncServers', async () => {
        // assert(serverManager.isSync);
        const host = await serverManager.getCurrentServerAddr();
        assert(host && /^\d+\.\d+\.\d+\.\d+$/.test(host));
        assert(serverManager.hasServerInCache('CURRENT_UNIT'));
        serverManager.syncServers();
        serverManager.syncServers();
      });

      it('should _syncServers periodically', async () => {
        mm.error(serverManager, 'fetchServerList', 'mock error');
        let error: unknown;
        try {
          await serverManager.await('error');
        } catch (err) {
          error = err;
        }
        assert(error instanceof Error);
        assert(error.name === 'NacosUpdateServersError');
        assert(error.message.includes('mock error'));
      });

      it('should update server list', async () => {
        serverManager.clearServerCache();
        mm.data(serverManager, 'request', null);
        mm.data(serverManager.snapshot, 'get', null);
        mm(serverManager, 'currentServerAddrMap', new Map());

        const host = await serverManager.getCurrentServerAddr('CURRENT_UNIT');
        assert(!host);
        mm.restore();
        await sleep(4000);

        assert(serverManager.hasServerInCache('CURRENT_UNIT'));
      });
    });
  });

  describe('use ip and direct mode', () => {
    let serverManager: ServerListManager;

    before(async () => {
      const configuration = createDefaultConfiguration({
        httpclient,
        serverAddr: '127.0.0.1:8848',
        cacheDir,
      });
      serverManager = new ServerListManager({ configuration });
      await serverManager.ready();
    });

    afterEach(mm.restore);

    after(async () => {
      serverManager.close();
      await rimraf(cacheDir);
      await sleep(4000);
    });

    it('should get server from direct mode', async () => {
      const addr = await serverManager.getServerInCache();
      assert(addr);
      assert(addr.hosts.length === 1);
      assert(addr.index === 0);
    });

    it('should get one addr from direct mode', async () => {
      const addr = await serverManager.getCurrentServerAddr();
      assert(addr && /^\d+\.\d+\.\d+\.\d+:\d+$/.test(addr));
    });
  });

  describe('use multiple server addresses in direct mode', () => {
    let serverManager: ServerListManager;

    before(async () => {
      const configuration = createDefaultConfiguration({
        httpclient,
        serverAddr: ['127.0.0.1:8848', '127.0.0.2:8848', '127.0.0.3:8848'],
        cacheDir,
      });
      serverManager = new ServerListManager({ configuration });
      await serverManager.ready();
    });

    after(async () => {
      serverManager.close();
      await rimraf(cacheDir);
      await sleep(4000);
    });

    it('should support serverAddr as array', async () => {
      const addr = await serverManager.getServerInCache();
      assert(addr);
      assert(addr.hosts.length === 3);
      assert(addr.hosts[0] === '127.0.0.1:8848');
      assert(addr.hosts[1] === '127.0.0.2:8848');
      assert(addr.hosts[2] === '127.0.0.3:8848');
      assert(addr.index === 0);
    });

    it('should round-robin through all servers', async () => {
      const servers = [];
      // The first getCurrentServerAddr() triggers one updateCurrentServer().
      servers.push(await serverManager.getCurrentServerAddr());
      // Subsequent rotation must be driven explicitly via updateCurrentServer().
      for (let i = 0; i < 4; i++) {
        await serverManager.updateCurrentServer();
        servers.push(await serverManager.getCurrentServerAddr());
      }
      // Should cycle through all 3 servers
      assert(servers[0] === '127.0.0.1:8848');
      assert(servers[1] === '127.0.0.2:8848');
      assert(servers[2] === '127.0.0.3:8848');
      assert(servers[3] === '127.0.0.1:8848'); // cycle restart
      assert(servers[4] === '127.0.0.2:8848');
    });
  });

  describe('use comma-separated server addresses in direct mode', () => {
    let serverManager: ServerListManager;

    before(async () => {
      const configuration = createDefaultConfiguration({
        httpclient,
        serverAddr: '127.0.0.1:8848, 127.0.0.2:8848 , 127.0.0.3:8848',
        cacheDir,
      });
      serverManager = new ServerListManager({ configuration });
      await serverManager.ready();
    });

    after(async () => {
      serverManager.close();
      await rimraf(cacheDir);
      await sleep(4000);
    });

    it('should support serverAddr as comma-separated string', async () => {
      const addr = await serverManager.getServerInCache();
      assert(addr);
      assert(addr.hosts.length === 3);
      assert(addr.hosts[0] === '127.0.0.1:8848');
      assert(addr.hosts[1] === '127.0.0.2:8848');
      assert(addr.hosts[2] === '127.0.0.3:8848');
      assert(addr.index === 0);
    });

    it('should round-robin through comma-separated servers', async () => {
      const servers = [];
      // The first getCurrentServerAddr() triggers one updateCurrentServer().
      servers.push(await serverManager.getCurrentServerAddr());
      // Subsequent rotation must be driven explicitly via updateCurrentServer().
      for (let i = 0; i < 3; i++) {
        await serverManager.updateCurrentServer();
        servers.push(await serverManager.getCurrentServerAddr());
      }
      assert(servers[0] === '127.0.0.1:8848');
      assert(servers[1] === '127.0.0.2:8848');
      assert(servers[2] === '127.0.0.3:8848');
      assert(servers[3] === '127.0.0.1:8848'); // cycle restart
    });
  });
});
