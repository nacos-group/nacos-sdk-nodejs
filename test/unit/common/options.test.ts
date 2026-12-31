import * as assert from 'assert';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { NacosValidationError } from '../../../packages/client/src/common/errors';

describe('test/unit/common/options.test.ts', () => {
  it('prefers endpoint over a fixed server list', () => {
    const options = normalizeCommonOptions({
      serverAddr: '127.0.0.1:8848',
      endpoint: 'addr.example.com',
    });
    assert.strictEqual(options.mode, 'endpoint');
    assert.strictEqual(options.endpoint, 'addr.example.com');
    assert.deepStrictEqual(options.servers, []);
  });

  it('requires serverAddr or endpoint', () => {
    assert.throws(() => normalizeCommonOptions({}), NacosValidationError);
  });

  it('normalizes a fixed server list', () => {
    const options = normalizeCommonOptions({ serverAddr: 'a:8848, b:8848' });
    assert.strictEqual(options.mode, 'serverAddr');
    assert.deepStrictEqual(options.servers, ['a:8848', 'b:8848']);
  });

  it('splits a fixed server list on commas and semicolons and trims entries', () => {
    const options = normalizeCommonOptions({ serverAddr: ' a:8848 ; b:8848 ,, c:8848; ' });
    assert.deepStrictEqual(options.servers, ['a:8848', 'b:8848', 'c:8848']);

    const arrayOptions = normalizeCommonOptions({
      serverAddr: ['d:8848;e:8848', ' f:8848 '],
    });
    assert.deepStrictEqual(arrayOptions.servers, ['d:8848', 'e:8848', 'f:8848']);
  });

  it('maps deprecated aliases and reports one warning per alias', () => {
    const options = normalizeCommonOptions({ serverList: ['a:8848'], ak: 'ak', sk: 'sk' });
    assert.deepStrictEqual(options.servers, ['a:8848']);
    assert.strictEqual(options.accessKey, 'ak');
    assert.strictEqual(options.secretKey, 'sk');
    assert.strictEqual(options.warnings.length, 3);
    for (const name of ['serverList', 'ak', 'sk']) {
      assert(
        options.warnings.some((warning) => warning.includes(name)),
        name,
      );
    }
  });

  it('lets the new option name win when both names are set', () => {
    const options = normalizeCommonOptions({
      serverAddr: 'new:8848',
      serverList: 'old:8848',
      accessKey: 'new-ak',
      ak: 'old-ak',
      secretKey: 'new-sk',
      sk: 'old-sk',
    });
    assert.deepStrictEqual(options.servers, ['new:8848']);
    assert.strictEqual(options.accessKey, 'new-ak');
    assert.strictEqual(options.secretKey, 'new-sk');
  });

  it('applies transport-specific defaults', () => {
    const grpc = normalizeCommonOptions({ serverAddr: 'a:8848' });
    assert.strictEqual(grpc.transport, 'grpc');
    assert.strictEqual(grpc.requestTimeout, 3000);
    assert.strictEqual(grpc.grpcPortOffset, 1000);
    assert.strictEqual(grpc.contextPath, 'nacos');
    assert.strictEqual(grpc.namespace, 'public');
    assert.strictEqual(grpc.ssl, false);

    const http = normalizeCommonOptions({ serverAddr: 'a:8848', transport: 'http' });
    assert.strictEqual(http.transport, 'http');
    assert.strictEqual(http.requestTimeout, 5000);
  });

  it('rejects an unknown transport', () => {
    assert.throws(
      () => normalizeCommonOptions({ serverAddr: 'a:8848', transport: 'udp' as never }),
      NacosValidationError,
    );
  });

  it('passes tls, cluster and an explicit timeout through', () => {
    const tls = { ca: 'ca.pem', cert: 'client.pem', key: 'client.key' };
    const options = normalizeCommonOptions({
      endpoint: 'addr.example.com',
      transport: 'grpc',
      tls,
      cluster: 'my-cluster',
      requestTimeout: 12000,
      grpcPortOffset: 500,
      contextPath: '/custom/',
    });
    assert.deepStrictEqual(options.tls, tls);
    assert.strictEqual(options.cluster, 'my-cluster');
    assert.strictEqual(options.requestTimeout, 12000);
    assert.strictEqual(options.grpcPortOffset, 500);
    assert.strictEqual(options.contextPath, 'custom');
  });

  it('defaults the HTTP credential cache policy and refresh window', () => {
    const options = normalizeCommonOptions({ serverAddr: 'a:8848' });
    assert.strictEqual(options.cacheSecurityCredentials, true);
    assert.strictEqual(options.timeToRefreshInMillisecond, 180000);
  });

  it('folds the Java-style credential aliases into the canonical fields', () => {
    const options = normalizeCommonOptions({
      serverAddr: 'a:8848',
      'security.credentials': '{"AccessKeyId":"alias-ak"}',
      'security.credentials.url': 'http://metadata.local/credentials',
      'ram.role.name': 'alias-role',
      'cache.security.credentials': 'false',
      'time.to.refresh.in.millisecond': '600000',
    });
    assert.strictEqual(options.securityCredentials, '{"AccessKeyId":"alias-ak"}');
    assert.strictEqual(options.securityCredentialsUrl, 'http://metadata.local/credentials');
    assert.strictEqual(options.ramRoleName, 'alias-role');
    assert.strictEqual(options.cacheSecurityCredentials, false);
    assert.strictEqual(options.timeToRefreshInMillisecond, 600000);
  });

  it('lets the canonical credential options win over the Java-style aliases', () => {
    const options = normalizeCommonOptions({
      serverAddr: 'a:8848',
      securityCredentials: 'canonical',
      'security.credentials': 'alias',
      securityCredentialsUrl: 'http://canonical.local/credentials',
      'security.credentials.url': 'http://alias.local/credentials',
      ramRoleName: 'canonical-role',
      'ram.role.name': 'alias-role',
      cacheSecurityCredentials: false,
      'cache.security.credentials': 'true',
      timeToRefreshInMillisecond: 1000,
      'time.to.refresh.in.millisecond': '2000',
    });
    assert.strictEqual(options.securityCredentials, 'canonical');
    assert.strictEqual(options.securityCredentialsUrl, 'http://canonical.local/credentials');
    assert.strictEqual(options.ramRoleName, 'canonical-role');
    assert.strictEqual(options.cacheSecurityCredentials, false);
    assert.strictEqual(options.timeToRefreshInMillisecond, 1000);
  });

  it('accepts the camelCase credential cache switch and refreshes on zero like HTTP', () => {
    const disabled = normalizeCommonOptions({
      serverAddr: 'a:8848',
      cacheSecurityCredentials: false,
      timeToRefreshInMillisecond: 0,
    });
    assert.strictEqual(disabled.cacheSecurityCredentials, false);
    assert.strictEqual(disabled.timeToRefreshInMillisecond, 180000);
  });
});
