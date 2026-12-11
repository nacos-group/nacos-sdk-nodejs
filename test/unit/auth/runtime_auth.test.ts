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
  RuntimeAuthOptions,
  RuntimeAuthRequest,
} from '../../../packages/client/src/auth/runtime_auth';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosLoginResponseError,
  NacosServerError,
} from '../../../packages/client/src/common/errors';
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createAuth(
  overrides: Record<string, unknown>,
  request: RuntimeAuthRequest,
  extra: Partial<RuntimeAuthOptions> = {},
  logger = createLogger(),
): NacosRuntimeAuth {
  return new NacosRuntimeAuth({
    common: normalizeCommonOptions({ serverAddr: '10.0.0.1:8848', ...overrides }),
    logger,
    request,
    ...extra,
  });
}

const loginBody = (accessToken: string, tokenTtl = 18000): string =>
  JSON.stringify({ accessToken, tokenTtl });

describe('test/unit/auth/runtime_auth.test.ts', () => {
  it('AUTH-08: sends no login and no token header when credentials are absent', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({}, async (url, options) => {
      calls.push({ url, options });
      return { status: 200, data: loginBody('unexpected') };
    });

    const login = await auth.login(['10.0.0.1:8848']);
    assert.deepStrictEqual(login, { server: '10.0.0.1:8848', headers: {} });
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {});
    auth.close();
  });

  it('AUTH-02: posts to the v3 login endpoint and stores the token and ttl', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async (url, options) => {
      calls.push({ url, options });
      return { status: 200, data: loginBody('token-abc') };
    });

    assert.deepStrictEqual(await auth.login(['10.0.0.1:8848']), {
      server: '10.0.0.1:8848',
      headers: { accessToken: 'token-abc' },
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, 'http://10.0.0.1:8848/nacos/v3/auth/user/login');
    assert.strictEqual(calls[0].options.method, 'POST');
    assert.strictEqual(calls[0].options.data, 'username=nacos&password=s3cret');
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-abc',
    });
    auth.close();
  });

  it('AUTH-03: falls back to the v1 users login endpoint on 404 or 501 only', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async (url, options) => {
      calls.push({ url, options });
      if (url.includes('/v3/')) {
        return { status: 404, data: '' };
      }
      return { status: 200, data: loginBody('token-v1') };
    });

    const login = await auth.login(['10.0.0.1:8848']);
    assert.deepStrictEqual(login.headers, { accessToken: 'token-v1' });
    assert.deepStrictEqual(
      calls.map((call) => call.url),
      [
        'http://10.0.0.1:8848/nacos/v3/auth/user/login',
        'http://10.0.0.1:8848/nacos/v1/auth/users/login',
      ],
    );
    auth.close();
  });

  it('AUTH-03: falls back to v1 when v3 answers 501', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async (url, options) => {
      calls.push({ url, options });
      if (url.includes('/v3/')) {
        return { status: 501, data: '' };
      }
      return { status: 200, data: loginBody('token-v1') };
    });

    const login = await auth.login(['10.0.0.1:8848']);
    assert.deepStrictEqual(login.headers, { accessToken: 'token-v1' });
    assert.deepStrictEqual(
      calls.map((call) => call.url),
      [
        'http://10.0.0.1:8848/nacos/v3/auth/user/login',
        'http://10.0.0.1:8848/nacos/v1/auth/users/login',
      ],
    );
    auth.close();
  });

  it('AUTH-03: does not fall back when v3 answers a different error', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async (url, options) => {
      calls.push({ url, options });
      return { status: 400, data: 'bad request' };
    });

    await assert.rejects(() => auth.login(['10.0.0.1:8848']), NacosServerError);
    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].url.includes('/v3/'));
    auth.close();
  });

  it('tries each server until one answers', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async (url) => {
      calls.push({ url, options: undefined as never });
      if (url.includes('10.0.0.1')) {
        throw new Error('connect ECONNREFUSED');
      }
      return { status: 200, data: loginBody('token-b') };
    });

    const login = await auth.login(['10.0.0.1:8848', '10.0.0.2:8848']);
    assert.strictEqual(login.server, '10.0.0.2:8848');
    assert.deepStrictEqual(login.headers, { accessToken: 'token-b' });
    assert.strictEqual(calls.length, 2);
    auth.close();
  });

  it('AUTH-04: rejects with NacosAuthError when credentials are rejected', async () => {
    const logger = createLogger();
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => ({ status: 403, data: '{"message":"forbidden"}' }),
      {},
      logger,
    );

    await assert.rejects(
      () => auth.login(['10.0.0.1:8848']),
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
    auth.close();
  });

  it('AUTH-16: treats an unreachable server as a connection error without leaking secrets', async () => {
    const logger = createLogger();
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.1:8848');
      },
      {},
      logger,
    );

    await assert.rejects(() => auth.login(['10.0.0.1:8848']), NacosConnectionError);
    const logged = logger.warnings.join('\n');
    assert.ok(!logged.includes('s3cret'), `logs must not contain the password: ${logged}`);
    assert.ok(!logged.includes('token'), `logs must not contain a token: ${logged}`);
    auth.close();
  });

  it('F1: rejects startup when a token has no tokenTtl with a login response error', async () => {
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async () => ({
      status: 200,
      data: '{"accessToken":"token-no-ttl"}',
    }));

    await assert.rejects(
      () => auth.login(['10.0.0.1:8848']),
      (error: unknown) =>
        error instanceof NacosLoginResponseError &&
        error instanceof NacosServerError &&
        !(error instanceof NacosAuthError) &&
        error.message.includes('missing tokenTtl') &&
        !error.message.includes('token-no-ttl'),
    );
    assert.strictEqual((auth as any).rejected, null);
    auth.close();
  });

  it('F1: rejects startup when tokenTtl is invalid with a login response error', async () => {
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async () => ({
      status: 200,
      data: '{"accessToken":"token-bad-ttl","tokenTtl":"soon"}',
    }));

    await assert.rejects(
      () => auth.login(['10.0.0.1:8848']),
      (error: unknown) =>
        error instanceof NacosLoginResponseError &&
        !(error instanceof NacosAuthError) &&
        error.message.includes('invalid tokenTtl'),
    );
    auth.close();
  });

  it('F1: rejects an invalid login JSON body as a login response error without leaking it', async () => {
    const auth = createAuth({ username: 'nacos', password: 's3cret' }, async () => ({
      status: 200,
      data: 'token-secret-not-json',
    }));

    await assert.rejects(
      () => auth.login(['10.0.0.1:8848']),
      (error: unknown) =>
        error instanceof NacosLoginResponseError &&
        error.message.includes('not valid JSON') &&
        !error.message.includes('token-secret-not-json'),
    );
    auth.close();
  });

  it('keeps the current token when a refresh response has no tokenTtl and retries', async () => {
    let now = 0;
    let calls = 0;
    let resolveThird!: (value: { status: number; data: string }) => void;
    const third = new Promise<{ status: number; data: string }>((resolve) => {
      resolveThird = resolve;
    });
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        calls += 1;
        if (calls === 1) {
          return { status: 200, data: loginBody('token-1', 15) };
        }
        if (calls === 2) {
          return { status: 200, data: '{"accessToken":"token-broken"}' };
        }
        return await third;
      },
      { now: () => now, random: () => 0, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    now = 20_000;
    await delay(20);
    assert.strictEqual(
      (auth as any).rejected,
      null,
      'a malformed TTL is not a rejected credential',
    );
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-1',
    });

    resolveThird({ status: 200, data: loginBody('token-3', 15) });
    now = 40_000;
    await delay(20);
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-3',
    });
    auth.close();
  });

  it('logs in when a username is set even with an empty password', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: 'nacos' }, async (url, options) => {
      calls.push({ url, options });
      return { status: 401, data: '' };
    });

    await assert.rejects(
      () => auth.login(['10.0.0.1:8848']),
      (error: unknown) => error instanceof NacosAuthError && error.resultCode === 401,
    );
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].options.data, 'username=nacos&password=');
    auth.close();
  });

  it('an empty username stays auth-off even when a password is set', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth({ username: '', password: 's3cret' }, async (url, options) => {
      calls.push({ url, options });
      return { status: 200, data: loginBody('unexpected') };
    });

    assert.deepStrictEqual(await auth.login(['10.0.0.1:8848']), {
      server: '10.0.0.1:8848',
      headers: {},
    });
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {});
    auth.close();
  });

  it('treats an empty securityCredentials string as not configured', async () => {
    let calls = 0;
    const auth = createAuth(
      { securityCredentials: '' },
      async () => {
        calls += 1;
        return { status: 200, data: '{}' };
      },
      { refreshIntervalMs: 2 },
    );

    assert.deepStrictEqual(await auth.login(['10.0.0.1:8848']), {
      server: '10.0.0.1:8848',
      headers: {},
    });
    await delay(20);
    assert.strictEqual(calls, 0, 'empty inline credentials must not fetch or refresh');
    assert.strictEqual((auth as any).refreshTimer, null);
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {});
    auth.close();
  });

  it('AUTH-08: returns no headers when the server has auth turned off', async () => {
    const calls: RecordedRequest[] = [];
    let now = 0;
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: '{}' };
      },
      { now: () => now, refreshIntervalMs: 1 },
    );

    assert.deepStrictEqual(await auth.login(['10.0.0.1:8848']), {
      server: '10.0.0.1:8848',
      headers: {},
    });
    now = 3_600_000;
    await delay(15);
    assert.strictEqual(calls.length, 1, 'auth off must not start a refresh');
    auth.close();
  });

  it('CON-05 / CON-18: uses the context path and the private TLS material', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      {
        username: 'nacos',
        password: 's3cret',
        contextPath: '/custom/',
        ssl: true,
        tls: { ca: 'ca-pem', cert: 'cert-pem', key: 'key-pem' },
      },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: loginBody('token-tls') };
      },
    );

    await auth.login(['10.0.0.1:8848']);
    assert.strictEqual(calls[0].url, 'https://10.0.0.1:8848/custom/v3/auth/user/login');
    assert.strictEqual(calls[0].options.ca, 'ca-pem');
    assert.strictEqual(calls[0].options.cert, 'cert-pem');
    assert.strictEqual(calls[0].options.key, 'key-pem');
    auth.close();
  });

  it('treats a private TLS configuration as TLS even without ssl', async () => {
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret', tls: { ca: 'ca-pem' } },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: loginBody('token-tls') };
      },
    );

    await auth.login(['10.0.0.1:8848']);
    assert.ok(calls[0].url.startsWith('https://'));
    assert.strictEqual(calls[0].options.ca, 'ca-pem');
    auth.close();
  });

  it('AUTH-09: refreshes inside the jitter window and keeps using the new token', async () => {
    let now = 0;
    let token = 'token-1';
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async (url, options) => {
        calls.push({ url, options });
        return { status: 200, data: loginBody(token, 15) };
      },
      // random 0 => window = ttl / 15 = 1s, threshold = 14s.
      { now: () => now, random: () => 0, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    assert.strictEqual(calls.length, 1);

    now = 13_000;
    await delay(15);
    assert.strictEqual(calls.length, 1, 'a token inside its refresh window must not refresh');

    token = 'token-2';
    now = 14_500;
    await delay(20);
    assert.strictEqual(calls.length, 2, 'the token must refresh once the window is reached');
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-2',
    });
    auth.close();
  });

  it('AUTH-09: applies the upper jitter bound from ttl / 10', async () => {
    let now = 0;
    let token = 'token-1';
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        calls.push({ url: '', options: undefined as never });
        return { status: 200, data: loginBody(token, 15) };
      },
      // random 1 => window = ttl / 10 = 1.5s, threshold = 13.5s.
      { now: () => now, random: () => 1, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    now = 13_000;
    await delay(15);
    assert.strictEqual(calls.length, 1, 'a token below the 13.5s threshold must not refresh');

    token = 'token-2';
    now = 13_600;
    await delay(20);
    assert.strictEqual(calls.length, 2, 'the token must refresh once the upper window is reached');
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-2',
    });
    auth.close();
  });

  it('AUTH-11: keeps the token and retries when a refresh cannot reach a server', async () => {
    let now = 0;
    let mode: 'ok' | 'down' = 'ok';
    let token = 'token-1';
    const logger = createLogger();
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async (url, options) => {
        calls.push({ url, options });
        if (mode === 'down') {
          throw new Error('connect ECONNREFUSED');
        }
        return { status: 200, data: loginBody(token, 15) };
      },
      { now: () => now, random: () => 0, refreshIntervalMs: 2 },
      logger,
    );

    await auth.login(['10.0.0.1:8848']);
    mode = 'down';
    now = 20_000;
    await delay(20);
    assert.ok(calls.length >= 2, 'the refresh must have been attempted');
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-1',
    });

    mode = 'ok';
    token = 'token-2';
    now = 40_000;
    await delay(20);
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
      accessToken: 'token-2',
    });
    assert.ok(!logger.warnings.join('\n').includes('token-1'), 'logs must not contain a token');
    auth.close();
  });

  it('AUTH-12: a rejected refresh emits error and later requests reject with NacosAuthError', async () => {
    let now = 0;
    let reject = false;
    const errors: unknown[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        if (reject) {
          return { status: 401, data: '{"message":"denied"}' };
        }
        return { status: 200, data: loginBody('token-1', 15) };
      },
      { now: () => now, random: () => 0, refreshIntervalMs: 2 },
    );
    auth.on('error', (error) => errors.push(error));

    await auth.login(['10.0.0.1:8848']);
    reject = true;
    now = 20_000;
    await delay(25);

    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0] instanceof NacosAuthError);
    assert.throws(
      () => auth.getHeaders('config', 'ConfigQueryRequest', {}),
      (error: unknown) => error instanceof NacosAuthError,
    );
    auth.close();
  });

  it('AUTH-13: marks a stale token for refresh at most once per 60 seconds', async () => {
    let now = 0;
    let token = 'token-1';
    const calls: RecordedRequest[] = [];
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        calls.push({ url: '', options: undefined as never });
        return { status: 200, data: loginBody(token, 3600) };
      },
      { now: () => now, random: () => 0, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    auth.markTokenStale();
    auth.markTokenStale();
    await delay(15);
    assert.strictEqual(calls.length, 2, 'two marks inside the guard must share one refresh');

    token = 'token-2';
    auth.markTokenStale();
    await delay(15);
    assert.strictEqual(calls.length, 2, 'a second mark within 60s must not refresh again');

    now = 61_000;
    auth.markTokenStale();
    await delay(15);
    assert.strictEqual(calls.length, 3);
    auth.close();
  });

  it('AUTH-03: refreshes through the v1 users login endpoint on 404 or 501', async () => {
    for (const fallbackStatus of [404, 501]) {
      let now = 0;
      let phase: 'initial' | 'refresh' = 'initial';
      const calls: RecordedRequest[] = [];
      const auth = createAuth(
        { username: 'nacos', password: 's3cret' },
        async (url, options) => {
          calls.push({ url, options });
          if (phase === 'initial') {
            return { status: 200, data: loginBody('token-1', 15) };
          }
          if (url.includes('/v3/')) {
            return { status: fallbackStatus, data: '' };
          }
          return { status: 200, data: loginBody('token-2', 15) };
        },
        { now: () => now, random: () => 0, refreshIntervalMs: 2 },
      );

      await auth.login(['10.0.0.1:8848']);
      phase = 'refresh';
      now = 20_000;
      await delay(20);
      assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {
        accessToken: 'token-2',
      });
      assert.deepStrictEqual(
        calls.map((call) => call.url).slice(1),
        [
          'http://10.0.0.1:8848/nacos/v3/auth/user/login',
          'http://10.0.0.1:8848/nacos/v1/auth/users/login',
        ],
        `refresh must fall back for HTTP ${fallbackStatus}`,
      );
      auth.close();
    }
  });

  it('P2-1 / LC-06: a close during login discards the token and never restarts the timer', async () => {
    let calls = 0;
    let resolveLogin: ((value: { status: number; data: string }) => void) | undefined;
    let started: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        calls += 1;
        started?.();
        return await new Promise((resolve) => {
          resolveLogin = resolve;
        });
      },
      { refreshIntervalMs: 2 },
    );

    const login = auth.login(['10.0.0.1:8848']);
    await requestStarted;
    auth.close();
    resolveLogin?.({ status: 200, data: loginBody('late-token', 15) });

    await assert.rejects(login, NacosConnectionError);
    assert.strictEqual((auth as any).token, null);
    assert.strictEqual((auth as any).refreshTimer, null);
    auth.markTokenStale();
    await delay(20);
    assert.strictEqual(calls, 1, 'a closed auth must not log in again');
  });

  it('P3-1: a refresh answer without a token stops the token refresh loop', async () => {
    let calls = 0;
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        calls += 1;
        if (calls === 1) {
          return { status: 200, data: loginBody('token-1', 3600) };
        }
        // The server turned authentication off. Returning no token must not
        // cause a login on every maintenance tick.
        return { status: 200, data: '' };
      },
      { refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    auth.markTokenStale();
    await delay(20);
    assert.strictEqual(calls, 2, 'the marked token must be refreshed once');
    assert.strictEqual((auth as any).token, null);
    assert.strictEqual((auth as any).refreshTimer, null);
    auth.markTokenStale();
    await delay(200);
    assert.strictEqual(calls, 2, 'a no-token answer must stop further refreshes');
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {});
    auth.close();
  });

  it('P1: a token-less reconnect login clears the old token and its refresh schedule', async () => {
    let requests = 0;
    let logins = 0;
    const auth = createAuth(
      { username: 'nacos', password: 's3cret' },
      async () => {
        requests += 1;
        logins += 1;
        return logins === 1
          ? { status: 200, data: loginBody('old-token', 15) }
          : { status: 200, data: '' };
      },
      { now: () => 0, refreshIntervalMs: 2 },
    );

    const first = await auth.login(['10.0.0.1:8848']);
    assert.deepStrictEqual(first.headers, { accessToken: 'old-token' });

    const second = await auth.login(['10.0.0.1:8848']);
    assert.deepStrictEqual(second.headers, {});
    assert.strictEqual((auth as any).token, null);
    assert.strictEqual((auth as any).tokenTtl, 0);
    assert.strictEqual((auth as any).refreshTimer, null);
    assert.deepStrictEqual(auth.getHeaders('config', 'ConfigQueryRequest', {}), {});

    requests = 0;
    auth.markTokenStale();
    await delay(20);
    assert.strictEqual(requests, 0, 'a token-less reconnect must stop token refreshes');
    auth.close();
  });

  it('P1: a token-less reconnect login keeps rotating dynamic credentials', async () => {
    let now = 0;
    let providerCalls = 0;
    let logins = 0;
    const auth = createAuth(
      {
        username: 'nacos',
        password: 's3cret',
        alibabaCloudCredentialsProvider: async () => {
          providerCalls += 1;
          return {
            accessKeyId: `dynamic-ak-${providerCalls}`,
            accessKeySecret: 'dynamic-sk',
          };
        },
      },
      async () => {
        logins += 1;
        return logins === 1
          ? { status: 200, data: loginBody('old-token', 3600) }
          : { status: 200, data: '' };
      },
      { now: () => now, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    await auth.login(['10.0.0.1:8848']);
    assert.strictEqual((auth as any).token, null);
    const loginsAfterReconnect = logins;
    const providerCallsAfterReconnect = providerCalls;

    now = 10_000;
    await delay(20);

    assert.strictEqual(logins, loginsAfterReconnect, 'no token login should run after reconnect');
    assert.ok(
      providerCalls > providerCallsAfterReconnect,
      'dynamic credentials must keep rotating after a token-less reconnect',
    );
    assert.strictEqual(
      auth.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      `dynamic-ak-${providerCalls}`,
    );
    auth.close();
  });

  it('AUTH-14 / WIRE-04: signs Config requests with the fixed RAM vector', async () => {
    const auth = createAuth(
      { accessKey: 'test-ak', secretKey: 'test-sk', namespace: 'ns' },
      async () => ({ status: 200, data: '{}' }),
      { now: () => 1700000000000 },
    );
    await auth.login(['10.0.0.1:8848']);

    const headers = auth.getHeaders('config', 'ConfigQueryRequest', {
      dataId: 'd',
      group: 'g',
      tenant: 'ns',
    });
    assert.deepStrictEqual(headers, {
      'Spas-AccessKey': 'test-ak',
      Timestamp: '1700000000000',
      'Spas-Signature': 'bT/4xG8p/HmiMzFMZVsGzEWX4kQ=',
    });
    auth.close();
  });

  it('AUTH-14: signs ConfigBatchListenRequest with an empty resource', async () => {
    // Java ClientWorker.getResource() returns an empty RequestResource for batch
    // listen requests, so the signature covers only the timestamp.
    const auth = createAuth(
      { accessKey: 'test-ak', secretKey: 'test-sk', namespace: 'ns' },
      async () => ({ status: 200, data: '{}' }),
      { now: () => 1700000000000 },
    );
    await auth.login(['10.0.0.1:8848']);

    const headers = auth.getHeaders('config', 'ConfigBatchListenRequest', {
      listen: true,
      configListenContexts: [{ dataId: 'd', group: 'g', tenant: 'ns', md5: '' }],
    });
    assert.deepStrictEqual(headers, {
      'Spas-AccessKey': 'test-ak',
      Timestamp: '1700000000000',
      'Spas-Signature': '9mbMOZMGEzvGKRT/hImOm7J4T/U=',
    });
    auth.close();
  });

  it('AUTH-14 / WIRE-04: signs Naming requests with the grouped service name', async () => {
    const auth = createAuth(
      { accessKey: 'test-ak', secretKey: 'test-sk' },
      async () => ({ status: 200, data: '{}' }),
      { now: () => 1700000000000 },
    );
    await auth.login(['10.0.0.1:8848']);

    const headers = auth.getHeaders('naming', 'InstanceRequest', {
      serviceName: 'svc',
      groupName: 'DEFAULT_GROUP',
    });
    assert.deepStrictEqual(headers, {
      ak: 'test-ak',
      signature: 'NnJUOFXSS/SKOZrnKlbJ5XUDE0A=',
      data: '1700000000000@@DEFAULT_GROUP@@svc',
    });
    auth.close();
  });

  it('WIRE-04: derives a v4 key and adds an STS security token', async () => {
    const auth = createAuth(
      {
        accessKey: 'test-ak',
        secretKey: 'test-sk',
        securityToken: 'sts-token',
        signatureRegionId: 'cn-hangzhou',
        namespace: 'ns',
      },
      async () => ({ status: 200, data: '{}' }),
      { now: () => 1700000000000 },
    );
    await auth.login(['10.0.0.1:8848']);

    const headers = auth.getHeaders('config', 'ConfigPublishRequest', {
      group: 'g',
      tenant: 'ns',
    });
    assert.strictEqual(headers['Spas-AccessKey'], 'test-ak');
    assert.strictEqual(headers['Spas-SecurityToken'], 'sts-token');
    assert.strictEqual(headers.signatureVersion, 'v4');
    assert.strictEqual(headers['Spas-Signature'], '+pQ8R2dsgVwOfHuPJqJO0WGDH/k=');
    auth.close();
  });

  it('P1: signs Config and Naming requests from Java-style inline credentials', async () => {
    const auth = createAuth(
      {
        'security.credentials': JSON.stringify({
          AccessKeyId: 'dotted-ak',
          AccessKeySecret: 'dotted-sk',
          SecurityToken: 'dotted-sts',
        }),
        namespace: 'ns',
      },
      async () => ({ status: 200, data: '{}' }),
      { now: () => 1700000000000 },
    );
    await auth.login(['10.0.0.1:8848']);

    const config = auth.getHeaders('config', 'ConfigQueryRequest', {
      group: 'g',
      tenant: 'ns',
    });
    assert.strictEqual(config['Spas-AccessKey'], 'dotted-ak');
    assert.strictEqual(config['Spas-SecurityToken'], 'dotted-sts');
    assert.ok(config['Spas-Signature'], 'the Config request must be signed');

    const naming = auth.getHeaders('naming', 'InstanceRequest', {
      serviceName: 'svc',
      groupName: 'DEFAULT_GROUP',
    });
    assert.strictEqual(naming.ak, 'dotted-ak');
    assert.strictEqual(naming['Spas-SecurityToken'], 'dotted-sts');
    assert.ok(naming.signature, 'the Naming request must be signed');
    auth.close();
  });

  it('resolves credentials from a provider before signing', async () => {
    const auth = createAuth(
      {
        alibabaCloudCredentialsProvider: async () => ({
          accessKeyId: 'provider-ak',
          accessKeySecret: 'provider-sk',
        }),
        namespace: 'ns',
      },
      async () => ({ status: 200, data: '{}' }),
      { now: () => 1700000000000 },
    );
    await auth.login(['10.0.0.1:8848']);

    const headers = auth.getHeaders('config', 'ConfigQueryRequest', { group: 'g', tenant: 'ns' });
    assert.strictEqual(headers['Spas-AccessKey'], 'provider-ak');
    auth.close();
  });

  it('rotates provider credentials on the maintenance timer without username login', async () => {
    let now = 0;
    let providerCalls = 0;
    const auth = createAuth(
      {
        alibabaCloudCredentialsProvider: async () => {
          providerCalls += 1;
          return {
            accessKeyId: now >= 5_000 ? 'ak-2' : 'ak-1',
            accessKeySecret: now >= 5_000 ? 'sk-2' : 'sk-1',
          };
        },
        namespace: 'ns',
      },
      async () => ({ status: 200, data: '{}' }),
      { now: () => now, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    const first = auth.getHeaders('config', 'ConfigQueryRequest', { group: 'g', tenant: 'ns' });
    assert.strictEqual(first['Spas-AccessKey'], 'ak-1');

    now = 5_000;
    await delay(20);
    const second = auth.getHeaders('config', 'ConfigQueryRequest', { group: 'g', tenant: 'ns' });
    assert.strictEqual(second['Spas-AccessKey'], 'ak-2');
    assert.ok(providerCalls > 1, 'the provider must be re-resolved without a username token');
    auth.close();
  });

  it('refreshes expiring credentials only inside the three-minute window', async () => {
    let now = 0;
    let providerCalls = 0;
    const auth = createAuth(
      {
        alibabaCloudCredentialsProvider: async () => {
          providerCalls += 1;
          return {
            accessKeyId: `ak-${providerCalls}`,
            accessKeySecret: `sk-${providerCalls}`,
            Expiration: new Date(now + 10 * 60 * 1000).toISOString(),
          };
        },
      },
      async () => ({ status: 200, data: '{}' }),
      { now: () => now, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    await delay(20);
    assert.strictEqual(providerCalls, 1, 'credentials far from expiry must not refresh');

    now = 7 * 60 * 1000 + 1;
    await delay(20);
    assert.ok(providerCalls > 1, 'credentials inside the window must refresh');
    assert.strictEqual(
      auth.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      `ak-${providerCalls}`,
    );
    auth.close();
  });

  it('P3-2: caches URI credentials without Expiration until they are invalidated', async () => {
    let fetches = 0;
    const auth = createAuth(
      { alibabaCloudCredentialsUri: 'http://metadata.local/credentials' },
      async () => {
        fetches += 1;
        return {
          status: 200,
          data: JSON.stringify({ AccessKeyId: 'uri-ak', AccessKeySecret: 'uri-sk' }),
        };
      },
      { refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    await delay(20);
    assert.strictEqual(fetches, 1, 'a credential without Expiration must be cached');
    assert.strictEqual(
      auth.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      'uri-ak',
    );
    auth.close();
  });

  it('P3-2: refreshes URI credentials inside the Expiration window', async () => {
    let now = 0;
    let fetches = 0;
    const auth = createAuth(
      { alibabaCloudCredentialsUri: 'http://metadata.local/credentials' },
      async () => {
        fetches += 1;
        return {
          status: 200,
          data: JSON.stringify({
            AccessKeyId: `uri-ak-${fetches}`,
            AccessKeySecret: `uri-sk-${fetches}`,
            Expiration: new Date(now + 10 * 60 * 1000).toISOString(),
          }),
        };
      },
      { now: () => now, refreshIntervalMs: 2 },
    );

    await auth.login(['10.0.0.1:8848']);
    await delay(20);
    assert.strictEqual(fetches, 1, 'credentials far from expiry must use the cache');

    now = 7 * 60 * 1000 + 1;
    await delay(20);
    assert.ok(fetches > 1, 'credentials inside the window must be fetched again');
    assert.strictEqual(
      auth.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      `uri-ak-${fetches}`,
    );
    auth.close();
  });

  it('P1: honors the Java-style credential cache switch for URL credentials', async () => {
    let fetches = 0;
    const request: RuntimeAuthRequest = async (_url, options) => {
      if (options.method !== 'GET') {
        return { status: 200, data: '' };
      }
      fetches += 1;
      return {
        status: 200,
        data: JSON.stringify({
          AccessKeyId: `url-ak-${fetches}`,
          AccessKeySecret: `url-sk-${fetches}`,
        }),
      };
    };

    const cached = createAuth(
      { 'security.credentials.url': 'http://metadata.local/credentials' },
      request,
      { refreshIntervalMs: 2 },
    );
    await cached.login(['10.0.0.1:8848']);
    await delay(20);
    assert.strictEqual(fetches, 1, 'the default cache must reuse the fetched credentials');
    assert.strictEqual(
      cached.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      'url-ak-1',
    );
    cached.close();

    fetches = 0;
    const uncached = createAuth(
      {
        'security.credentials.url': 'http://metadata.local/credentials',
        'cache.security.credentials': 'false',
      },
      request,
      { refreshIntervalMs: 2 },
    );
    await uncached.login(['10.0.0.1:8848']);
    await delay(20);
    assert.ok(fetches > 1, 'a disabled cache must fetch again on the next tick');
    assert.strictEqual(
      uncached.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      `url-ak-${fetches}`,
    );
    uncached.close();
  });

  it('P1: uses the configured credential refresh window for URL credentials', async () => {
    async function resolveWith(overrides: Record<string, unknown>) {
      let fetches = 0;
      const auth = createAuth(
        {
          'security.credentials.url': 'http://metadata.local/credentials',
          ...overrides,
        },
        async (_url, options) => {
          if (options.method !== 'GET') {
            return { status: 200, data: '' };
          }
          fetches += 1;
          return {
            status: 200,
            data: JSON.stringify({
              AccessKeyId: `window-ak-${fetches}`,
              AccessKeySecret: 'window-sk',
              Expiration: new Date(5 * 60 * 1000).toISOString(),
            }),
          };
        },
        { now: () => 0, refreshIntervalMs: 2 },
      );
      await auth.login(['10.0.0.1:8848']);
      await delay(20);
      return { auth, fetches: () => fetches };
    }

    const byDefault = await resolveWith({});
    assert.strictEqual(byDefault.fetches(), 1, 'five minutes is outside the default window');
    byDefault.auth.close();

    const byAlias = await resolveWith({ 'time.to.refresh.in.millisecond': '600000' });
    assert.ok(byAlias.fetches() > 1, 'ten minutes covers the five-minute remainder');
    assert.strictEqual(
      byAlias.auth.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      `window-ak-${byAlias.fetches()}`,
    );
    byAlias.auth.close();

    const byCamel = await resolveWith({ timeToRefreshInMillisecond: 600000 });
    assert.ok(byCamel.fetches() > 1, 'the camelCase option must apply too');
    byCamel.auth.close();
  });

  it('P1: refetches URL credentials outside the window when caching is disabled', async () => {
    async function resolveWith(cacheOptions: Record<string, unknown>): Promise<{
      auth: NacosRuntimeAuth;
      fetches: () => number;
    }> {
      let fetches = 0;
      const auth = createAuth(
        {
          'security.credentials.url': 'http://metadata.local/credentials',
          ...cacheOptions,
        },
        async (_url, options) => {
          if (options.method !== 'GET') {
            return { status: 200, data: '' };
          }
          fetches += 1;
          return {
            status: 200,
            data: JSON.stringify({
              AccessKeyId: `ak-${fetches}`,
              AccessKeySecret: `sk-${fetches}`,
              SecurityToken: `sts-${fetches}`,
              Expiration: new Date(5 * 60 * 1000).toISOString(),
            }),
          };
        },
        { now: () => 0, refreshIntervalMs: 2 },
      );
      await auth.login(['10.0.0.1:8848']);
      assert.strictEqual(fetches, 1, 'startup must fetch once');
      await delay(20);
      return { auth, fetches: () => fetches };
    }

    function assertRotated(auth: NacosRuntimeAuth, fetches: number): void {
      const config = auth.getHeaders('config', 'ConfigQueryRequest', { group: 'g' });
      assert.strictEqual(config['Spas-AccessKey'], `ak-${fetches}`);
      assert.strictEqual(config['Spas-SecurityToken'], `sts-${fetches}`);
      const naming = auth.getHeaders('naming', 'InstanceRequest', {
        serviceName: 'svc',
        groupName: 'DEFAULT_GROUP',
      });
      assert.strictEqual(naming.ak, `ak-${fetches}`);
      assert.strictEqual(naming['Spas-SecurityToken'], `sts-${fetches}`);
    }

    const disabled = await resolveWith({ cacheSecurityCredentials: false });
    assert.ok(disabled.fetches() > 1, 'camelCase cache=false must refetch on the maintenance tick');
    assertRotated(disabled.auth, disabled.fetches());
    disabled.auth.close();

    const dottedDisabled = await resolveWith({ 'cache.security.credentials': 'false' });
    assert.ok(
      dottedDisabled.fetches() > 1,
      'dotted cache=false must refetch on the maintenance tick',
    );
    assertRotated(dottedDisabled.auth, dottedDisabled.fetches());
    dottedDisabled.auth.close();

    const enabled = await resolveWith({});
    assert.strictEqual(enabled.fetches(), 1, 'the default cache must keep the first credentials');
    const cachedConfig = enabled.auth.getHeaders('config', 'ConfigQueryRequest', { group: 'g' });
    assert.strictEqual(cachedConfig['Spas-AccessKey'], 'ak-1');
    assert.strictEqual(cachedConfig['Spas-SecurityToken'], 'sts-1');
    enabled.auth.close();
  });

  it('P3-3: keeps the last usable credentials when a URI body is invalid', async () => {
    let now = 0;
    let fetches = 0;
    const logger = createLogger();
    const auth = createAuth(
      { alibabaCloudCredentialsUri: 'http://metadata.local/credentials' },
      async () => {
        fetches += 1;
        if (fetches === 1) {
          return {
            status: 200,
            data: JSON.stringify({
              AccessKeyId: 'ak-1',
              AccessKeySecret: 'sk-1',
              Expiration: new Date(now + 10 * 60 * 1000).toISOString(),
            }),
          };
        }
        if (fetches === 2) {
          return { status: 200, data: '<html>sk-1</html>' };
        }
        return { status: 200, data: JSON.stringify({ AccessKeyId: 'ak-2' }) };
      },
      { now: () => now, refreshIntervalMs: 2 },
      logger,
    );

    await auth.login(['10.0.0.1:8848']);
    now = 7 * 60 * 1000 + 1;
    await delay(20);
    now = 8 * 60 * 1000;
    await delay(20);

    assert.ok(fetches >= 3, 'invalid bodies must be retried on later ticks');
    assert.strictEqual(
      auth.getHeaders('config', 'ConfigQueryRequest', {})['Spas-AccessKey'],
      'ak-1',
    );
    const logged = logger.warnings.join('\n');
    assert.ok(logged.includes('credential source returned incomplete credentials'));
    assert.ok(!logged.includes('sk-1'), `logs must not contain the old secret: ${logged}`);
    auth.close();
  });

  it('keeps static AK/SK off the maintenance timer and stops rotating credentials on close', async () => {
    const staticAuth = createAuth(
      { accessKey: 'static-ak', secretKey: 'static-sk' },
      async () => ({ status: 200, data: '{}' }),
      { refreshIntervalMs: 2 },
    );
    await staticAuth.login(['10.0.0.1:8848']);
    await delay(20);
    assert.strictEqual(
      (staticAuth as any).refreshTimer,
      null,
      'static credentials must not schedule a maintenance timer',
    );

    let providerCalls = 0;
    const rotating = createAuth(
      {
        alibabaCloudCredentialsProvider: async () => {
          providerCalls += 1;
          return { accessKeyId: 'ak', accessKeySecret: 'sk' };
        },
      },
      async () => ({ status: 200, data: '{}' }),
      { refreshIntervalMs: 2 },
    );
    await rotating.login(['10.0.0.1:8848']);
    await delay(20);
    const callsBeforeClose = providerCalls;
    rotating.close();
    await delay(20);
    assert.strictEqual(providerCalls, callsBeforeClose, 'close must stop credential refreshes');
    assert.strictEqual((rotating as any).refreshTimer, null);

    staticAuth.close();
  });

  it('P3-2: redacts rotating secrets and STS tokens from refresh warnings', async () => {
    const logger = createLogger();
    let providerCalls = 0;
    const auth = createAuth(
      {
        alibabaCloudCredentialsProvider: async () => {
          providerCalls += 1;
          if (providerCalls === 1) {
            return {
              accessKeyId: 'dynamic-ak',
              accessKeySecret: 'dynamic-secret',
              SecurityToken: 'dynamic-sts',
            };
          }
          throw new Error('provider failed with dynamic-secret and dynamic-sts');
        },
      },
      async () => ({ status: 200, data: '{}' }),
      { refreshIntervalMs: 2 },
      logger,
    );

    await auth.login(['10.0.0.1:8848']);
    await delay(20);
    assert.ok(providerCalls > 1, 'the provider refresh must have failed');
    const logged = logger.warnings.join('\n');
    assert.ok(logged.includes('***'), `expected redaction markers: ${logged}`);
    assert.ok(!logged.includes('dynamic-secret'), `logs must not contain the secret: ${logged}`);
    assert.ok(!logged.includes('dynamic-sts'), `logs must not contain the STS token: ${logged}`);
    const headers = auth.getHeaders('config', 'ConfigQueryRequest', { group: 'g' });
    assert.strictEqual(headers['Spas-AccessKey'], 'dynamic-ak');
    assert.strictEqual(headers['Spas-SecurityToken'], 'dynamic-sts');
    auth.close();
  });

  it('AUTH-16: never logs a password, token or secret key on refresh failure', async () => {
    let now = 0;
    let logins = 0;
    const logger = createLogger();
    const auth = createAuth(
      {
        username: 'nacos',
        password: 's3cret',
        accessKey: 'test-ak',
        secretKey: 'super-secret-key',
      },
      async () => {
        logins += 1;
        if (logins === 1) {
          return { status: 200, data: loginBody('token-secret', 15) };
        }
        throw new Error('refresh failed s3cret token-secret super-secret-key');
      },
      { now: () => now, random: () => 0, refreshIntervalMs: 2 },
      logger,
    );
    await auth.login(['10.0.0.1:8848']);
    now = 20_000;
    await delay(15);

    assert.ok(logins > 1, 'the refresh must have failed');
    const logged = logger.warnings.join('\n');
    for (const secret of ['s3cret', 'token-secret', 'super-secret-key']) {
      assert.ok(!logged.includes(secret), `logs must not contain ${secret}: ${logged}`);
    }
    auth.close();
  });
});
