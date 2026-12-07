import * as assert from 'assert';
import {
  NacosError,
  NacosErrorCode,
  NacosConnectionError,
  NacosTimeoutError,
  NacosServerError,
  NacosAuthError,
  NacosValidationError,
  NacosUnsupportedError,
} from '../../../packages/client/src/common/errors';

describe('test/unit/common/errors.test.ts', () => {
  it('builds the error hierarchy with stable codes and causes', () => {
    const cause = new Error('socket closed');
    const cases = [
      {
        error: new NacosConnectionError('not connected', { cause }),
        code: NacosErrorCode.CONNECTION_UNAVAILABLE,
      },
      { error: new NacosValidationError('bad input'), code: NacosErrorCode.VALIDATION_ERROR },
      { error: new NacosUnsupportedError('unsupported'), code: NacosErrorCode.UNSUPPORTED },
    ];

    for (const { error, code } of cases) {
      assert(error instanceof NacosError, `${error.name} must extend NacosError`);
      assert(error instanceof Error, `${error.name} must extend Error`);
      assert.strictEqual(error.code, code);
      assert.strictEqual(error.name, error.constructor.name);
    }
    assert.strictEqual(cases[0].error.cause, cause);
  });

  it('uses the request-timeout code, with an override for a lost connection', () => {
    const timeout = new NacosTimeoutError('request timed out');
    assert(timeout instanceof NacosError);
    assert.strictEqual(timeout.code, NacosErrorCode.REQUEST_TIMEOUT);

    const lost = new NacosTimeoutError('connection lost', {
      code: NacosErrorCode.CONNECTION_LOST,
    });
    assert.strictEqual(lost.code, NacosErrorCode.CONNECTION_LOST);
  });

  it('keeps the server fields on server and auth errors', () => {
    const server = new NacosServerError('server rejected', { resultCode: 500, errorCode: 301 });
    assert(server instanceof NacosError);
    assert.strictEqual(server.code, NacosErrorCode.SERVER_ERROR);
    assert.strictEqual(server.resultCode, 500);
    assert.strictEqual(server.errorCode, 301);

    const auth = new NacosAuthError('forbidden', { resultCode: 403, errorCode: 403 });
    assert(auth instanceof NacosServerError);
    assert.strictEqual(auth.code, NacosErrorCode.AUTH_ERROR);
    assert.strictEqual(auth.resultCode, 403);
    assert.strictEqual(auth.errorCode, 403);
  });
});
