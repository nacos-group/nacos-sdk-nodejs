/*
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

// One side of the cross-process isolation test. The parent starts two of these
// with different namespaces and asserts that same-named resources never cross.
require('ts-node/register/transpile-only');
const { setTimeout: setTimer } = require('timers');
const { NacosConfigClient, NacosNamingClient } = require('../../packages/client/src');

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const delay = (ms) => new Promise((resolve) => setTimer(resolve, ms));
const env = process.env;
const serverAddr = `${env.NACOS_HOST}:${env.NACOS_PORT}`;

(async () => {
  const config = new NacosConfigClient({
    serverAddr,
    namespace: env.NAMESPACE,
    username: env.NACOS_USERNAME,
    password: env.NACOS_PASSWORD,
    cacheDir: env.CACHE_DIR,
    logger,
  });
  const naming = new NacosNamingClient({
    logger,
    serverAddr,
    namespace: env.NAMESPACE,
    username: env.NACOS_USERNAME,
    password: env.NACOS_PASSWORD,
  });
  config.on('error', () => {});
  naming.on('error', () => {});

  await Promise.all([config.ready(), naming.ready()]);
  await config.publishSingle(env.DATA_ID, 'DEFAULT_GROUP', env.VALUE);
  await naming.registerInstance(env.SERVICE_NAME, { ip: env.IP, port: 8080 });

  let value = null;
  let ips = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    value = await config.getConfig(env.DATA_ID, 'DEFAULT_GROUP');
    const hosts = await naming.getAllInstances(env.SERVICE_NAME, 'DEFAULT_GROUP', '', false);
    ips = hosts.map((host) => host.ip);
    if (value === env.VALUE && ips.includes(env.IP)) {
      break;
    }
    await delay(100);
  }
  if (typeof process.send === 'function') {
    process.send({ value, ips });
  }

  await config.remove(env.DATA_ID, 'DEFAULT_GROUP');
  await naming.deregisterInstance(env.SERVICE_NAME, { ip: env.IP, port: 8080 });
  await config.close();
  await naming.close();
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
