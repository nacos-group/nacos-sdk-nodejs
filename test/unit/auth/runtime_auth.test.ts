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
import {
  NacosRuntimeAuth,
  RuntimeAuthRequest,
} from '../../../packages/client/src/auth/runtime_auth';
import { NacosAuthError } from '../../../packages/client/src/common/errors';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';

interface RecordedRequest {
  url: string;
  options: Parameters<RuntimeAuthRequest>[1];
}

function createLogger(): {
  warnings: string[];
  info(): void;
  debug(): void;
  warn(...a: unknown[]): void;
  error(): void;
} {
  const warnings: string[] = [];
  return {
    warnings,
    info() {},
    debug() {},
    error() {},
    warn(...args: unknown[]) {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    },
  };
}

function createAuth(
  overrides: Record<string, unknown>,
  request: RuntimeAuthRequest,
  logger = createLogger(),
): NacosRuntimeAuth {
  return new NacosRuntimeAuth({
    common: normalizeCommonOptions({ serverAddr: '10.0.0.1:8848', ...overrides }),
    logger,
    request,
  });
}

describe('test/unit/auth/runtime_auth.test.ts', () => {
  it('AUTH-08: sends no login and no token header when credentials are absent', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({}, async (url, options) => {
      calls.push({ url, options });
      return { status: 200, data: '{"accessToken":"unexpected"}' };
    });

    assert.deepStrictEqual(await auth.login('10.0.0.1:8848'), {});
    assert.strictEqual(calls.length, 0);
  });

  it('posts v1 login credentials and returns the access token', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async (url, options) => {
      calls.push({ url, options });
      return { status: 200, data: '{"accessToken":"token-abc","tokenTtl":18000}' };
    });

    assert.deepStrictEqual(await auth.login('10.0.0.1:8848'), { accessToken: 'token-abc' });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'http://10.0.0.1:8848/nacos/v1/auth/login');
    assert.strictEqual(calls[0].options.method, 'POST');
    assert.strictEqual(calls[0].options.data, 'username=nacos&password=s3cret');
  });

  it('uses the configured context path and TLS', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret', contextPath: '/custom/', ssl: true },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: '{"accessToken":"token-abc"}' };
      },
    );

    await auth.login('10.0.0.1:8848');
    assert.strictEqual(calls[0].url, 'https://10.0.0.1:8848/custom/v1/auth/login');
  });

  it('CON-18: applies the private CA and client certificate to the login request', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      {
        username: 'nacos',
        password: 's3cret',
        ssl: true,
        tls: { ca: 'ca-pem', cert: 'cert-pem', key: 'key-pem' },
      },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: '{"accessToken":"token-abc"}' };
      },
    );

    await auth.login('10.0.0.1:8848');
    assert.strictEqual(calls[0].url, 'https://10.0.0.1:8848/nacos/v1/auth/login');
    assert.strictEqual(calls[0].options.ca, 'ca-pem');
    assert.strictEqual(calls[0].options.cert, 'cert-pem');
    assert.strictEqual(calls[0].options.key, 'key-pem');
  });

  it('CON-18: treats a private TLS configuration as TLS even without ssl', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret', tls: { ca: 'ca-pem' } },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: '{"accessToken":"token-abc"}' };
      },
    );

    await auth.login('10.0.0.1:8848');
    assert.strictEqual(calls[0].url, 'https://10.0.0.1:8848/nacos/v1/auth/login');
    assert.strictEqual(calls[0].options.ca, 'ca-pem');
  });

  it('AUTH-04: rejects with NacosAuthError when credentials are rejected', async () => {
    const logger = createLogger();
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => ({ status: 403, data: '{"message":"forbidden"}' }),
      logger,
    );

    await assert.rejects(
      () => auth.login('10.0.0.1:8848'),
      (error: unknown) =>
        error instanceof NacosAuthError &&
        error.resultCode === 403 &&
        error.errorCode === 403 &&
        !error.message.includes('s3cret'),
    );
    assert.ok(
      !logger.warnings.join('\n').includes('s3cret'),
      `logs must not contain the password: ${logger.warnings.join('\n')}`,
    );
  });

  it('AUTH-08: returns no headers when the server has auth turned off', async () => {
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async () => ({
      status: 200,
      data: '{}',
    }));

    assert.deepStrictEqual(await auth.login('10.0.0.1:8848'), {});
  });

  it('treats a non-JSON login response as auth off without logging the body', async () => {
    const logger = createLogger();
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => ({ status: 200, data: '<html>not-json</html>' }),
      logger,
    );

    assert.deepStrictEqual(await auth.login('10.0.0.1:8848'), {});
    assert.ok(
      !logger.warnings.join('\n').includes('not-json'),
      `logs must not echo the response body: ${logger.warnings.join('\n')}`,
    );
  });

  it('AUTH-16: a network failure keeps the legacy lenient behavior without leaking secrets', async () => {
    const logger = createLogger();
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.1:8848');
      },
      logger,
    );

    assert.deepStrictEqual(await auth.login('10.0.0.1:8848'), {});
    const logged = logger.warnings.join('\n');
    assert.ok(!logged.includes('s3cret'), `logs must not contain the password: ${logged}`);
    assert.ok(!logged.includes('token'), `logs must not contain a token: ${logged}`);
  });
});
