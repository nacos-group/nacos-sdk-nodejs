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
    assert.strictEqual(await configProxy.getConfig('unit.data', 'DEFAULT_GROUP'), 'hello');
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

    const response = await rpc.request(payload, 50);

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
