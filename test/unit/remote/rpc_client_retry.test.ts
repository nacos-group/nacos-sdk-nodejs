import * as assert from 'assert';
import { EventEmitter } from 'events';
import { RpcClient, RpcTransport } from '../../../packages/client/src/remote/rpc_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { RpcTransportClient } from '../../../packages/client/src/remote/rpc_transport_client';
import { PayloadCodec, Payload } from '../../../packages/client/src/remote/payload_codec';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';
import { GrpcNamingProxy } from '../../../packages/client/src/naming/grpc_proxy';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosErrorCode,
  NacosServerError,
  NacosTimeoutError,
} from '../../../packages/client/src/common/errors';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

type Outcome =
  | { kind: 'ok'; type?: string; body?: any }
  | { kind: 'error'; body: any }
  | { kind: 'throw'; error: Error };

class ScriptedTransport extends EventEmitter implements RpcTransport {
  outcomes: Outcome[];
  requests = 0;
  closed = false;
  connectGate: Promise<void> | null = null;
  requestGate: Promise<void> | null = null;
  private codec = new PayloadCodec();

  constructor(outcomes: Outcome[]) {
    super();
    this.outcomes = outcomes;
  }

  async connect(): Promise<void> {
    if (this.connectGate) await this.connectGate;
  }

  async request(): Promise<Payload> {
    const outcome = this.outcomes[Math.min(this.requests, this.outcomes.length - 1)];
    this.requests += 1;
    if (this.requestGate) await this.requestGate;
    if (outcome.kind === 'throw') throw outcome.error;
    if (outcome.kind === 'error') {
      return this.codec.encode({ requestId: 'error', ...outcome.body }, 'ErrorResponse');
    }
    return this.codec.encode(
      { requestId: 'ok', resultCode: 200, ...(outcome.body || {}) },
      outcome.type || 'InstanceResponse',
    );
  }

  streamWrite(): void {}

  close(): void {
    this.closed = true;
  }
}

function createRpc(
  servers: string[],
  transports: Record<string, ScriptedTransport>,
  requestTimeout = 100,
  auth?: any,
) {
  const common = normalizeCommonOptions({ serverAddr: servers.join(','), requestTimeout });
  const provider = new ServerListProvider({ common, logger });
  const created: string[] = [];
  const rpc = new RpcClient({
    common,
    module: 'naming',
    logger,
    serverList: provider,
    auth,
    createGrpcClient: (server: string) => {
      created.push(server);
      return transports[server] || new ScriptedTransport([{ kind: 'ok' }]);
    },
    reconnectBaseDelay: 5000,
    reconnectMaxDelay: 5000,
    healthCheckIdle: 100000,
    healthCheckTimeout: 10,
    healthCheckRetries: 1,
  });
  return { rpc, created, common };
}

const codec = new PayloadCodec();
const payload = codec.encode({}, 'InstanceRequest');

describe('test/unit/remote/rpc_client_retry.test.ts', () => {
  it('completes the call when a later attempt succeeds after an ErrorResponse', async () => {
    const transport = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 500, resultCode: 500 } },
      { kind: 'ok', type: 'InstanceResponse', body: { resultCode: 200 } },
    ]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();

    const response = await rpc.request(payload, 20);

    assert.strictEqual(transport.requests, 2);
    assert.strictEqual(codec.decode(response).type, 'InstanceResponse');
    rpc.close();
  });

  it('CON-21: a Config query and a Naming query retry an ErrorResponse through the domain proxies', async () => {
    const configTransport = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 500, resultCode: 500 } },
      {
        kind: 'ok',
        type: 'ConfigQueryResponse',
        body: { resultCode: 200, content: 'hello' },
      },
    ]);
    const configRpc = createRpc(['a:8848'], { 'a:8848': configTransport });
    const configProxy = new GrpcConfigProxy({
      transportClient: new RpcTransportClient(configRpc.rpc),
      namespace: 'public',
      logger,
    });
    await configRpc.rpc.connect();
    const configRecord = await configProxy.query('unit.data', 'DEFAULT_GROUP');
    assert.strictEqual(configRecord?.content, 'hello');
    assert.strictEqual(configTransport.requests, 2);
    configRpc.rpc.close();

    const namingTransport = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 500, resultCode: 500 } },
      {
        kind: 'ok',
        type: 'QueryServiceResponse',
        body: {
          resultCode: 200,
          serviceInfo: {
            name: 'unit.svc',
            groupName: 'DEFAULT_GROUP',
            hosts: [{ ip: '10.0.0.9', port: 8848 }],
            cacheMillis: 3000,
          },
        },
      },
    ]);
    const namingRpc = createRpc(['a:8848'], { 'a:8848': namingTransport });
    const namingProxy = new GrpcNamingProxy({
      transportClient: new RpcTransportClient(namingRpc.rpc),
      namespace: 'public',
      logger,
    });
    await namingRpc.rpc.connect();
    const view = JSON.parse(await namingProxy.queryList('unit.svc', '', 0, false));
    assert.strictEqual(view.hosts.length, 1);
    assert.strictEqual(view.hosts[0].ip, '10.0.0.9');
    assert.strictEqual(view.hosts[0].port, 8848);
    assert.strictEqual(namingTransport.requests, 2);
    namingRpc.rpc.close();
  });

  it('preserves the final server error after all attempts fail', async () => {
    const transport = new ScriptedTransport([
      {
        kind: 'error',
        body: { errorCode: 500, resultCode: 500, message: 'server rejected' },
      },
    ]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();

    await assert.rejects(
      () => rpc.request(payload, 20),
      (error: unknown) =>
        error instanceof NacosServerError &&
        error.errorCode === 500 &&
        error.resultCode === 500 &&
        error.message.includes('server rejected'),
    );
    assert.strictEqual(transport.requests, 4);
    rpc.close();
  });

  it('classifies a sent attempt whose result is unknown as a timeout', async () => {
    const transport = new ScriptedTransport([
      { kind: 'throw', error: new Error('socket timed out') },
    ]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();

    await assert.rejects(
      () => rpc.request(payload, 20),
      (error: unknown) =>
        error instanceof NacosTimeoutError && error.code === NacosErrorCode.CONNECTION_LOST,
    );
    assert.strictEqual(transport.requests, 4);
    rpc.close();
  });

  it('classifies an early ErrorResponse followed by timeouts by the last attempt', async () => {
    const transport = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 500, resultCode: 500 } },
      { kind: 'throw', error: new Error('socket timed out') },
    ]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();

    await assert.rejects(
      () => rpc.request(payload, 20),
      (error: unknown) =>
        error instanceof NacosTimeoutError && error.code === NacosErrorCode.CONNECTION_LOST,
    );
    rpc.close();
  });

  it('AUTH-13: a call that keeps getting 403 rejects with NacosAuthError', async () => {
    const transport = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 403, resultCode: 403, message: 'forbidden' } },
    ]);
    let staleMarks = 0;
    const auth = {
      async login(servers: string[]) {
        return { server: servers[0], headers: { accessToken: 'token' } };
      },
      markTokenStale() {
        staleMarks += 1;
      },
    };
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport }, 100, auth);
    await rpc.connect();

    await assert.rejects(
      () => rpc.request(payload, 20),
      (error: unknown) =>
        error instanceof NacosAuthError && error.resultCode === 403 && error.errorCode === 403,
    );
    assert.ok(staleMarks > 0, 'a 403 must mark the token for refresh');
    rpc.close();
  });

  it('switches servers on 301 and completes on the next connection', async () => {
    const first = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 301, resultCode: 500 } },
    ]);
    const second = new ScriptedTransport([{ kind: 'ok', type: 'InstanceResponse' }]);
    const { rpc, created } = createRpc(
      ['a:8848', 'b:8848'],
      { 'a:8848': first, 'b:8848': second },
      200,
    );
    await rpc.connect();

    const response = await rpc.request(payload, 150);

    assert.deepStrictEqual(created, ['a:8848', 'b:8848']);
    assert.strictEqual(first.requests, 1);
    assert.strictEqual(codec.decode(response).type, 'InstanceResponse');
    rpc.close();
  });

  it('returns a normal typed business response without retrying', async () => {
    const transport = new ScriptedTransport([
      { kind: 'ok', type: 'InstanceResponse', body: { resultCode: 500, errorCode: 500 } },
    ]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();

    const response = await rpc.request(payload, 20);

    assert.strictEqual(transport.requests, 1);
    assert.strictEqual(codec.decode(response).body.resultCode, 500);
    rpc.close();
  });

  it('requestOnce does not retry', async () => {
    const transport = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 500, resultCode: 500 } },
      { kind: 'ok', type: 'InstanceResponse' },
    ]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();

    await assert.rejects(() => rpc.requestOnce(payload, 20), NacosServerError);
    assert.strictEqual(transport.requests, 1);
    rpc.close();
  });

  it('CON-23: stops retrying after the caller timeout budget is exhausted', async () => {
    const transport = new ScriptedTransport([
      { kind: 'throw', error: new Error('socket timed out') },
    ]);
    const request = transport.request.bind(transport);
    transport.request = async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return request();
    };
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport }, 500);
    await rpc.connect();

    const start = Date.now();
    await assert.rejects(() => rpc.request(payload, 20), NacosTimeoutError);
    assert.strictEqual(transport.requests, 1);
    assert(Date.now() - start < 200, 'the caller deadline must bound retries');
    rpc.close();
  });

  it('CON-23: retries within a caller timeout longer than the configured default', async () => {
    const transport = new ScriptedTransport([
      { kind: 'throw', error: new Error('socket timed out') },
    ]);
    const request = transport.request.bind(transport);
    transport.request = async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return request();
    };
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport }, 20);
    await rpc.connect();

    await assert.rejects(() => rpc.request(payload, 500), NacosTimeoutError);
    assert.strictEqual(transport.requests, 4);
    rpc.close();
  });

  it('rejects with a connection error when no attempt can be sent', async () => {
    const transport = new ScriptedTransport([{ kind: 'ok' }]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
    await rpc.connect();
    rpc.close();

    await assert.rejects(() => rpc.request(payload, 20), NacosConnectionError);
    assert.strictEqual(transport.requests, 0);
  });

  it('LC-06: rejects a request immediately after close without waiting for the budget', async () => {
    const transport = new ScriptedTransport([{ kind: 'ok' }]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport }, 1000);
    await rpc.connect();
    rpc.close();

    const start = Date.now();
    await assert.rejects(() => rpc.request(payload, 50), NacosConnectionError);
    assert(Date.now() - start < 200, 'a closed runtime must not wait for the budget');
    assert.strictEqual(transport.requests, 0);
  });

  for (const method of ['request', 'requestWithEpoch', 'requestOnce'] as const) {
    it(`LC-06: close promptly rejects a pending unary ${method} without another attempt`, async () => {
      const transport = new ScriptedTransport([{ kind: 'ok' }]);
      let release!: () => void;
      transport.requestGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { rpc } = createRpc(['a:8848'], { 'a:8848': transport }, 5000);
      await rpc.connect();
      const pending = rpc[method](payload, 5000).then(
        () => null,
        (error: unknown) => error,
      );
      try {
        assert.strictEqual(transport.requests, 1);
        rpc.close();
        const outcome = await Promise.race([
          pending,
          new Promise<string>((resolve) => setTimeout(() => resolve('still pending'), 100)),
        ]);
        assert(outcome instanceof NacosConnectionError, `expected closed error, got ${outcome}`);
        assert(!(outcome instanceof NacosTimeoutError));
        release();
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(transport.requests, 1, 'shutdown must prevent subsequent attempts');
        assert.strictEqual(await pending, outcome, 'a late success must not replace rejection');
      } finally {
        rpc.close();
        release();
      }
    });

    it(`LC-06: ${method} rejects a success queued just before close`, async () => {
      const transport = new ScriptedTransport([{ kind: 'ok' }]);
      let release!: () => void;
      transport.requestGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { rpc } = createRpc(['a:8848'], { 'a:8848': transport });
      await rpc.connect();
      const pending = rpc[method](payload, 20);
      release();
      rpc.close();
      await assert.rejects(pending, NacosConnectionError);
      assert.strictEqual(transport.requests, 1);
    });
  }

  for (const method of ['requestWithEpoch', 'requestOnce'] as const) {
    for (const protocolError of [false, true]) {
      it(`isolates late ${protocolError ? 'protocol' : 'typed'} auth responses in ${method}`, async () => {
        let staleMarks = 0;
        const auth = {
          async login(servers: string[]) {
            return { server: servers[0], headers: {} };
          },
          markTokenStale() {
            staleMarks += 1;
          },
        };
        const body = { resultCode: 403, errorCode: 403 };
        const first = new ScriptedTransport([
          protocolError ? { kind: 'error', body } : { kind: 'ok', body },
        ]);
        const second = new ScriptedTransport([
          { kind: 'error', body: { resultCode: 500, errorCode: 500 } },
        ]);
        let release!: () => void;
        first.requestGate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { rpc } = createRpc(
          ['a:8848', 'b:8848'],
          { 'a:8848': first, 'b:8848': second },
          1000,
          auth,
        );
        await rpc.connect();
        const pending = rpc[method](payload, 20);
        try {
          const connected = new Promise<void>((resolve) => rpc.once('connected', resolve));
          (rpc as any).backoff = 1;
          first.emit('disconnected', new Error('old stream ended'));
          await connected;
          assert.strictEqual(rpc.epoch, 3);
          (rpc as any).lastActivity = 123;
          release();
          if (protocolError) {
            await assert.rejects(pending, NacosServerError);
          } else {
            const result = await pending;
            if (method === 'requestWithEpoch') {
              assert.strictEqual((result as { epoch: number }).epoch, 1);
            }
          }
          assert.strictEqual(staleMarks, 0, 'old auth responses must not mark the current token');
          assert.strictEqual((rpc as any).lastActivity, 123);
          assert.strictEqual(second.closed, false);
          assert.strictEqual(rpc.epoch, 3);
        } finally {
          release();
          rpc.close();
        }
      });
    }
  }

  it('isolates a late response when the same transport object has entered a new epoch', async () => {
    let staleMarks = 0;
    const auth = {
      async login(servers: string[]) {
        return { server: servers[0], headers: {} };
      },
      markTokenStale() {
        staleMarks += 1;
      },
    };
    const transport = new ScriptedTransport([
      { kind: 'ok', body: { resultCode: 403, errorCode: 403 } },
    ]);
    let release!: () => void;
    transport.requestGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { rpc } = createRpc(
      ['a:8848', 'b:8848'],
      { 'a:8848': transport, 'b:8848': transport },
      1000,
      auth,
    );
    await rpc.connect();
    const pending = rpc.requestWithEpoch(payload);
    try {
      const connected = new Promise<void>((resolve) => rpc.once('connected', resolve));
      (rpc as any).backoff = 1;
      transport.emit('disconnected');
      await connected;
      (rpc as any).lastActivity = 123;
      release();
      assert.strictEqual((await pending).epoch, 1);
      assert.strictEqual(rpc.epoch, 3);
      assert.strictEqual(staleMarks, 0, 'transport identity alone must not authorize side effects');
      assert.strictEqual((rpc as any).lastActivity, 123);
    } finally {
      release();
      rpc.close();
    }
  });

  it('does not mark authentication while classifying an exhausted late 403', async () => {
    let staleMarks = 0;
    const auth = {
      async login(servers: string[]) {
        return { server: servers[0], headers: {} };
      },
      markTokenStale() {
        staleMarks += 1;
      },
    };
    const first = new ScriptedTransport([
      { kind: 'error', body: { resultCode: 403, errorCode: 403 } },
    ]);
    const second = new ScriptedTransport([{ kind: 'ok' }]);
    let release!: () => void;
    first.requestGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { rpc } = createRpc(['a:8848', 'b:8848'], { 'a:8848': first, 'b:8848': second }, 1, auth);
    await rpc.connect();
    const pending = rpc.requestWithEpoch(payload);
    try {
      const connected = new Promise<void>((resolve) => rpc.once('connected', resolve));
      (rpc as any).backoff = 5;
      first.emit('disconnected');
      await connected;
      release();
      await assert.rejects(pending, NacosAuthError);
      assert.strictEqual(second.requests, 0, 'the retry budget is exhausted');
      assert.strictEqual(staleMarks, 0, 'final-error construction must have no side effects');
    } finally {
      release();
      rpc.close();
    }
  });

  it('CON-11: a 301 recovery does not block the foreground call beyond its budget', async () => {
    const first = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 301, resultCode: 500 } },
    ]);
    const second = new ScriptedTransport([{ kind: 'ok', type: 'InstanceResponse' }]);
    let releaseConnect!: () => void;
    second.connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const { rpc, created } = createRpc(
      ['a:8848', 'b:8848'],
      { 'a:8848': first, 'b:8848': second },
      30,
    );
    await rpc.connect();

    const start = Date.now();
    await assert.rejects(() => rpc.request(payload, 20), NacosTimeoutError);
    assert(Date.now() - start < 1000, 'the foreground call must stop at its budget');
    assert(created.includes('b:8848'), 'recovery should continue in the background');

    const connected = new Promise<void>((resolve) => {
      rpc.once('connected', () => resolve());
    });
    releaseConnect();
    await connected;
    assert.strictEqual(rpc.state, 'RUNNING');
    rpc.close();
  });

  it('CON-11: concurrent recoveries share one connection attempt', async () => {
    const first = new ScriptedTransport([
      { kind: 'error', body: { errorCode: 301, resultCode: 500 } },
    ]);
    const second = new ScriptedTransport([{ kind: 'ok', type: 'InstanceResponse' }]);
    let releaseConnect!: () => void;
    second.connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const { rpc, created } = createRpc(
      ['a:8848', 'b:8848'],
      { 'a:8848': first, 'b:8848': second },
      30,
    );
    await rpc.connect();

    const firstRecovery = (rpc as any).startRecovery(new Error('301'));
    const secondRecovery = (rpc as any).startRecovery(new Error('301'));
    assert.strictEqual(firstRecovery, secondRecovery);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepStrictEqual(created, ['a:8848', 'b:8848']);
    assert.strictEqual((rpc as any).startRecovery(new Error('301')), firstRecovery);

    releaseConnect();
    await firstRecovery;
    rpc.close();
  });

  it('LC-06: close rejects a request waiting for a reconnect', async () => {
    const transport = new ScriptedTransport([{ kind: 'ok' }]);
    const { rpc } = createRpc(['a:8848'], { 'a:8848': transport }, 5000);
    await rpc.connect();
    transport.emit('disconnected', new Error('lost'));

    const pending = rpc.request(payload, 5000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const start = Date.now();
    rpc.close();
    await assert.rejects(pending, NacosConnectionError);
    assert(Date.now() - start < 200, 'close must reject a waiting request promptly');
  });
});
