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

import * as assert from 'assert';
import { parseServerAddress } from '../../../packages/client/src/address';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe('test/unit/address/parse_server_address.test.ts', () => {
  it('CON-24: parses bracketed IPv6 addresses with and without a port', () => {
    assert.deepStrictEqual(parseServerAddress('[::1]:8848'), { host: '[::1]', port: 8848 });
    assert.deepStrictEqual(parseServerAddress('[::1]'), { host: '[::1]', port: 8848 });
    assert.deepStrictEqual(parseServerAddress('  [2001:db8::1]:9848  '), {
      host: '[2001:db8::1]',
      port: 9848,
    });
    assert.deepStrictEqual(parseServerAddress('[2001:db8::1]', 7848), {
      host: '[2001:db8::1]',
      port: 7848,
    });
    assert.deepStrictEqual(parseServerAddress('http://[::1]:8080/nacos'), {
      host: '[::1]',
      port: 8080,
    });
    assert.deepStrictEqual(parseServerAddress('https://[2001:db8::1]/nacos'), {
      host: '[2001:db8::1]',
      port: 8848,
    });
  });

  it('CON-24: normalizes unbracketed IPv6 literals with the default port', () => {
    assert.deepStrictEqual(parseServerAddress('::1'), { host: '[::1]', port: 8848 });
    assert.deepStrictEqual(parseServerAddress('2001:db8::1', 7848), {
      host: '[2001:db8::1]',
      port: 7848,
    });
    assert.deepStrictEqual(parseServerAddress('fe80::1%eth0'), {
      host: '[fe80::1%eth0]',
      port: 8848,
    });
  });

  it('CON-24: keeps IPv4, hostname, scheme and path handling unchanged', () => {
    assert.deepStrictEqual(parseServerAddress('127.0.0.1:8848'), { host: '127.0.0.1', port: 8848 });
    assert.deepStrictEqual(parseServerAddress('nacos.example.com'), {
      host: 'nacos.example.com',
      port: 8848,
    });
    assert.deepStrictEqual(parseServerAddress('http://nacos.example.com:8080/nacos'), {
      host: 'nacos.example.com',
      port: 8080,
    });
  });

  it('CON-24: builds valid gRPC targets and HTTP URLs for IPv6 servers', () => {
    const common = normalizeCommonOptions({ serverAddr: '[::1]' });
    const provider = new ServerListProvider({ common, logger });

    assert.deepStrictEqual(provider.getGrpcTarget('[::1]'), { host: '[::1]', port: 9848 });
    assert.deepStrictEqual(provider.getGrpcTarget('[::1]:8848'), {
      host: '[::1]',
      port: 9848,
    });
    assert.strictEqual(provider.getHttpBaseUrl('[::1]:8848'), 'http://[::1]:8848/nacos');
    assert.strictEqual(provider.getHttpBaseUrl('[::1]'), 'http://[::1]:8848/nacos');
    assert.strictEqual(provider.getHttpBaseUrl('::1'), 'http://[::1]:8848/nacos');
    assert.doesNotThrow(() => new URL(provider.getHttpBaseUrl('::1')!));
    assert.doesNotThrow(() => new URL(provider.getHttpBaseUrl('[::1]')!));
  });
});
