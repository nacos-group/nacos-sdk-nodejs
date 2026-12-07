import * as assert from 'assert';
import { EventEmitter } from 'events';
import { RpcClient, RpcTransport } from '../../../packages/client/src/remote/rpc_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { PayloadCodec, Payload } from '../../../packages/client/src/remote/payload_codec';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { RuntimeAuth } from '../../../packages/client/src/auth/runtime_auth';
import { NacosAuthError } from '../../../packages/client/src/common/errors';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

class FakeTransport extends EventEmitter implements RpcTransport {
  connectError: Error | null = null;
  requestError: Error | null = null;
  requests: Payload[] = [];
  pushHandlers = new Map<string, (request: any) => any>();
  closed = false;
  private codec = new PayloadCodec();

  async connect(): Promise<void> {
    if (this.connectError) throw this.connectError;
  }

  async request(payload: Payload): Promise<Payload> {
    if (this.requestError) throw this.requestError;
    this.requests.push(payload);
    return this.codec.encode({ resultCode: 200 }, 'HealthCheckResponse');
  }

  streamWrite(): void {}

  onServerPush(type: string, handler: (request: any) => any): void {
    this.pushHandlers.set(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.pushHandlers.delete(type);
  }

  close(): void {
    this.closed = true;
  }
}

function createRpc(
  options: {
    servers?: string[];
    reconnectBaseDelay?: number;
    reconnectMaxDelay?: number;
    healthCheckIdle?: number;
    healthCheckTimeout?: number;
    healthCheckRetries?: number;
    connectFailures?: number;
    auth?: RuntimeAuth;
  } = {},
) {
  const servers = options.servers || ['a:8848'];
  const common = normalizeCommonOptions({ serverAddr: servers.join(',') });
  const provider = new ServerListProvider({ common, logger });
  const created: Array<{ server: string; transport: FakeTransport }> = [];
  const authHeaders: Array<Record<string, string>> = [];
  let failures = options.connectFailures || 0;

  const rpc = new RpcClient({
    common,
    module: 'naming',
    logger,
    serverList: provider,
    auth: options.auth,
    createGrpcClient: (server: string, headers: Record<string, string>) => {
      authHeaders.push(headers);
      const transport = new FakeTransport();
      if (failures > 0) {
        failures -= 1;
        transport.connectError = new Error('connect failed');
      }
      created.push({ server, transport });
      return transport;
    },
    reconnectBaseDelay: options.reconnectBaseDelay ?? 10,
    reconnectMaxDelay: options.reconnectMaxDelay ?? 25,
    healthCheckIdle: options.healthCheckIdle ?? 1000,
    healthCheckTimeout: options.healthCheckTimeout ?? 10,
    healthCheckRetries: options.healthCheckRetries ?? 3,
  });
  return { rpc, provider, created, authHeaders };
}

function waitForEvent(emitter: EventEmitter, event: string, timeout = 1000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeout);
    emitter.once(event, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

describe('test/unit/remote/rpc_client_state.test.ts', () => {
  it('enters RUNNING, increments the epoch and shuts down', async () => {
    const { rpc } = createRpc();
    const events: string[] = [];
    rpc.on('connected', () => events.push('connected'));

    await rpc.connect();
    assert.strictEqual(rpc.state, 'RUNNING');
    assert.strictEqual(rpc.epoch, 1);
    assert.deepStrictEqual(events, ['connected']);

    rpc.close();
    assert.strictEqual(rpc.state, 'SHUTDOWN');
  });

  it('reconnects after a disconnect with a new epoch', async () => {
    const { rpc, created } = createRpc({ reconnectBaseDelay: 10 });
    await rpc.connect();
    const nextConnected = waitForEvent(rpc, 'connected');

    created[0].transport.emit('disconnected', new Error('lost'));
    assert.strictEqual(rpc.state, 'UNHEALTHY');
    await nextConnected;

    assert.strictEqual(rpc.state, 'RUNNING');
    assert.strictEqual(rpc.epoch, 3);
    assert.strictEqual(created.length, 2);
    rpc.close();
  });

  it('doubles the reconnect delay and caps it', async () => {
    const { rpc } = createRpc({
      connectFailures: 3,
      reconnectBaseDelay: 10,
      reconnectMaxDelay: 25,
    });
    const delays: number[] = [];
    rpc.on('reconnecting', (delay: number) => delays.push(delay));

    await assert.rejects(() => rpc.connect());
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.deepStrictEqual(delays.slice(0, 3), [10, 20, 25]);
    rpc.close();
  });

  it('prefers the server named in a ConnectReset', async () => {
    const { rpc, created } = createRpc({
      servers: ['a:8848', 'b:8848'],
      reconnectBaseDelay: 10,
    });
    await rpc.connect();
    const nextConnected = waitForEvent(rpc, 'connected');

    created[0].transport.emit('connectReset', { serverIp: 'b:8848' });
    await nextConnected;

    assert.deepStrictEqual(
      created.map((item) => item.server),
      ['a:8848', 'b:8848'],
    );
    rpc.close();
  });

  it('enters UNHEALTHY after the health check retries fail', async () => {
    const { rpc, created } = createRpc({
      reconnectBaseDelay: 5000,
      healthCheckIdle: 10,
      healthCheckTimeout: 5,
      healthCheckRetries: 2,
    });
    await rpc.connect();
    created[0].transport.requestError = new Error('health check failed');
    const disconnected = waitForEvent(rpc, 'disconnected');

    await disconnected;
    assert.strictEqual(rpc.state, 'UNHEALTHY');
    rpc.close();
  });

  it('AUTH-04: stops after rejected credentials instead of reconnecting', async () => {
    const auth: RuntimeAuth = {
      async login() {
        throw new NacosAuthError('credentials rejected');
      },
    };
    const { rpc, created } = createRpc({ auth, reconnectBaseDelay: 10 });

    await assert.rejects(() => rpc.connect(), NacosAuthError);
    assert.strictEqual(rpc.state, 'SHUTDOWN');

    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(created.length, 0);
  });

  it('reconnects when a server list refresh removes the current server', async () => {
    const { rpc, provider, created } = createRpc({
      servers: ['a:8848', 'b:8848'],
      reconnectBaseDelay: 10,
    });
    await rpc.connect();
    const nextConnected = waitForEvent(rpc, 'connected');

    provider.emit('reconnect', 'a:8848');
    await nextConnected;

    assert.strictEqual(rpc.state, 'RUNNING');
    assert.deepStrictEqual(
      created.map((item) => item.server),
      ['a:8848', 'b:8848'],
    );
    rpc.close();
  });

  it('logs in on every connection and passes the token headers to the transport', async () => {
    const logins: string[] = [];
    const auth: RuntimeAuth = {
      async login(server: string) {
        logins.push(server);
        return { accessToken: `token-${server}` };
      },
    };
    const { rpc, created, authHeaders } = createRpc({
      servers: ['a:8848', 'b:8848'],
      reconnectBaseDelay: 10,
      auth,
    });

    await rpc.connect();
    assert.deepStrictEqual(logins, ['a:8848']);
    assert.deepStrictEqual(authHeaders[0], { accessToken: 'token-a:8848' });

    const nextConnected = waitForEvent(rpc, 'connected');
    created[0].transport.emit('disconnected', new Error('lost'));
    await nextConnected;
    assert.deepStrictEqual(logins, ['a:8848', 'b:8848']);
    assert.deepStrictEqual(authHeaders[1], { accessToken: 'token-b:8848' });
    rpc.close();
  });

  it('installs server push handlers on the current and reconnected transports', async () => {
    const { rpc, created } = createRpc({ reconnectBaseDelay: 10 });
    const handler = (): { resultCode: number } => ({ resultCode: 200 });
    rpc.onServerPush('ConfigChangeNotifyRequest', handler);

    await rpc.connect();
    assert.strictEqual(
      created[0].transport.pushHandlers.get('ConfigChangeNotifyRequest'),
      handler,
      'a handler registered before connect must reach the first transport',
    );

    const nextConnected = waitForEvent(rpc, 'connected');
    created[0].transport.emit('disconnected', new Error('lost'));
    await nextConnected;
    assert.strictEqual(
      created[1].transport.pushHandlers.get('ConfigChangeNotifyRequest'),
      handler,
      'a reconnect must reinstall the handler on the new transport',
    );

    rpc.removeServerPushHandler('ConfigChangeNotifyRequest');
    assert.strictEqual(created[1].transport.pushHandlers.has('ConfigChangeNotifyRequest'), false);
    rpc.close();
  });

  it('does not reconnect after close', async () => {
    const { rpc, created } = createRpc({ reconnectBaseDelay: 10 });
    await rpc.connect();
    rpc.close();

    created[0].transport.emit('disconnected');
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.strictEqual(rpc.state, 'SHUTDOWN');
    assert.strictEqual(created.length, 1);
  });
});
