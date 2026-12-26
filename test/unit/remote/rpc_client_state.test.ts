import * as assert from 'assert';
import { EventEmitter } from 'events';
import { RpcClient, RpcTransport } from '../../../packages/client/src/remote/rpc_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { PayloadCodec, Payload } from '../../../packages/client/src/remote/payload_codec';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { RuntimeAuth } from '../../../packages/client/src/auth/runtime_auth';
import { NacosAuthError, NacosConnectionError } from '../../../packages/client/src/common/errors';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

class FakeTransport extends EventEmitter implements RpcTransport {
  connectError: Error | null = null;
  requestError: Error | null = null;
  connectGate: Promise<void> | null = null;
  healthGate: Promise<void> | null = null;
  abilityTable: Record<string, boolean> = {};
  supportAbilityNegotiation = false;
  healthOutcome: 'ok' | 'throw' | { errorCode: number; resultCode: number } = 'ok';
  requests: Payload[] = [];
  pushHandlers = new Map<string, (request: any) => any>();
  closed = false;
  private codec = new PayloadCodec();

  async connect(): Promise<unknown> {
    if (this.connectGate) await this.connectGate;
    if (this.connectError) throw this.connectError;
    return {
      connectionId: 'fake',
      supportAbilityNegotiation: this.supportAbilityNegotiation,
      abilityTable: this.abilityTable,
    };
  }

  async request(payload: Payload): Promise<Payload> {
    if (this.requestError) throw this.requestError;
    this.requests.push(payload);
    const decoded = this.codec.decode(payload);
    if (decoded.type === 'HealthCheckRequest') {
      if (this.healthGate) await this.healthGate;
      if (this.healthOutcome === 'throw') throw new Error('health check failed');
      if (this.healthOutcome === 'ok') {
        return this.codec.encode({ resultCode: 200, errorCode: 0 }, 'HealthCheckResponse');
      }
      return this.codec.encode({ requestId: 'health', ...this.healthOutcome }, 'ErrorResponse');
    }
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
    connectGates?: Record<string, Promise<void>>;
    transportAbilities?: Record<
      string,
      { abilityTable?: Record<string, boolean>; supportAbilityNegotiation?: boolean }
    >;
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
      transport.connectGate = options.connectGates?.[server] || null;
      const abilities = options.transportAbilities?.[server];
      if (abilities) {
        transport.abilityTable = abilities.abilityTable || {};
        transport.supportAbilityNegotiation = abilities.supportAbilityNegotiation ?? false;
      }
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

  it('prefers a ConnectReset target named by serverIp and serverPort', async () => {
    const { rpc, created } = createRpc({
      servers: ['a:9848', 'b:9848'],
      reconnectBaseDelay: 10,
    });
    await rpc.connect();
    const nextConnected = waitForEvent(rpc, 'connected');

    created[0].transport.emit('connectReset', { serverIp: 'b', serverPort: '9848' });
    await nextConnected;

    assert.deepStrictEqual(
      created.map((item) => item.server),
      ['a:9848', 'b:9848'],
    );
    rpc.close();
  });

  it('prefers a ConnectReset target by host and port for a bare listed server', async () => {
    const { rpc, created } = createRpc({
      servers: ['a', 'b'],
      reconnectBaseDelay: 10,
    });
    await rpc.connect();
    const nextConnected = waitForEvent(rpc, 'connected');

    created[0].transport.emit('connectReset', { serverIp: 'b', serverPort: '8848' });
    await nextConnected;

    assert.deepStrictEqual(
      created.map((item) => item.server),
      ['a', 'b'],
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

  it('P2-2: later requests surface the shutdown reason', async () => {
    const { rpc } = createRpc();
    await rpc.connect();
    const payload = new PayloadCodec().encode({ requestId: 'r' }, 'HealthCheckRequest');
    const reason = new NacosAuthError('credentials rejected');

    rpc.close(reason);

    await assert.rejects(
      () => rpc.request(payload),
      (error: unknown) => error === reason,
    );
    await assert.rejects(
      () => rpc.requestOnce(payload),
      (error: unknown) => error === reason,
    );
    assert.strictEqual(rpc.getShutdownError(), reason);
  });

  it('P2-2: an ordinary shutdown still reports a connection error', async () => {
    const { rpc } = createRpc();
    await rpc.connect();
    const payload = new PayloadCodec().encode({ requestId: 'r' }, 'HealthCheckRequest');

    rpc.close();

    await assert.rejects(
      () => rpc.request(payload),
      (error: unknown) =>
        error instanceof NacosConnectionError && !(error instanceof NacosAuthError),
    );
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
    const logins: string[][] = [];
    const auth: RuntimeAuth = {
      async login(servers: string[]) {
        logins.push(servers);
        const server = servers[0];
        return { server, headers: { accessToken: `token-${server}` } };
      },
    };
    const { rpc, created, authHeaders } = createRpc({
      servers: ['a:8848', 'b:8848'],
      reconnectBaseDelay: 10,
      auth,
    });

    await rpc.connect();
    assert.deepStrictEqual(logins, [['a:8848', 'b:8848']]);
    assert.deepStrictEqual(authHeaders[0], { accessToken: 'token-a:8848' });

    const nextConnected = waitForEvent(rpc, 'connected');
    created[0].transport.emit('disconnected', new Error('lost'));
    await nextConnected;
    assert.deepStrictEqual(logins, [
      ['a:8848', 'b:8848'],
      ['b:8848', 'a:8848'],
    ]);
    assert.deepStrictEqual(authHeaders[1], { accessToken: 'token-b:8848' });
    rpc.close();
  });

  it('installs server push handlers on the current and reconnected transports', async () => {
    const { rpc, created } = createRpc({ reconnectBaseDelay: 10 });
    const handler = (): { resultCode: number } => ({ resultCode: 200 });
    rpc.onServerPush('ConfigChangeNotifyRequest', handler);

    await rpc.connect();
    const firstHandler = created[0].transport.pushHandlers.get('ConfigChangeNotifyRequest');
    assert.deepStrictEqual(
      firstHandler?.({}),
      handler(),
      'a handler registered before connect must reach the first transport',
    );

    const nextConnected = waitForEvent(rpc, 'connected');
    created[0].transport.emit('disconnected', new Error('lost'));
    await nextConnected;
    const nextHandler = created[1].transport.pushHandlers.get('ConfigChangeNotifyRequest');
    assert.deepStrictEqual(
      nextHandler?.({}),
      handler(),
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

  it('LC-06: close during login settles the attempt and stays shut down', async () => {
    let releaseLogin!: (login: { server: string; headers: Record<string, string> }) => void;
    const login = new Promise<{ server: string; headers: Record<string, string> }>((resolve) => {
      releaseLogin = resolve;
    });
    const auth: RuntimeAuth = { login: () => login };
    const { rpc, created } = createRpc({ auth });
    const events: string[] = [];
    rpc.on('connected', () => events.push('connected'));

    const pending = rpc.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    rpc.close();
    releaseLogin({ server: 'a:8848', headers: { accessToken: 'late' } });

    await assert.rejects(pending, NacosConnectionError);
    assert.strictEqual(rpc.state, 'SHUTDOWN');
    assert.strictEqual(created.length, 0);
    assert.deepStrictEqual(events, []);
  });

  it('LC-06: close during the handshake closes the transport and never emits connected', async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const { rpc, created } = createRpc({ connectGates: { 'a:8848': gate } });
    const events: string[] = [];
    rpc.on('connected', () => events.push('connected'));

    const pending = rpc.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(created.length, 1);
    rpc.close();
    releaseConnect();

    await assert.rejects(pending, NacosConnectionError);
    assert.strictEqual(rpc.state, 'SHUTDOWN');
    assert.strictEqual(created[0].transport.closed, true);
    assert.deepStrictEqual(events, []);
  });

  it('LC-06: close during a background reconnect stays shut down', async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const { rpc, created } = createRpc({
      servers: ['a:8848', 'b:8848'],
      reconnectBaseDelay: 10,
      connectGates: { 'b:8848': gate },
    });
    await rpc.connect();
    created[0].transport.emit('disconnected');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.strictEqual(created.length, 2);

    const events: string[] = [];
    rpc.on('connected', () => events.push('connected'));
    rpc.close();
    releaseConnect();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual(rpc.state, 'SHUTDOWN');
    assert.strictEqual(created[1].transport.closed, true);
    assert.deepStrictEqual(events, []);
  });

  it('CON-16: keeps negotiated abilities per connection and resets on reconnect', async () => {
    const { rpc, created } = createRpc({
      servers: ['a:8848', 'b:8848'],
      reconnectBaseDelay: 10,
      transportAbilities: {
        'a:8848': { abilityTable: { FEATURE: true, OFF: false }, supportAbilityNegotiation: true },
        'b:8848': { abilityTable: { FEATURE: false }, supportAbilityNegotiation: true },
      },
    });
    await rpc.connect();

    assert.strictEqual(rpc.supports('FEATURE'), true);
    assert.strictEqual(rpc.supports('OFF'), false);
    assert.strictEqual(rpc.supports('MISSING'), false);
    assert.deepStrictEqual(rpc.abilities, { FEATURE: true, OFF: false });

    const nextConnected = waitForEvent(rpc, 'connected');
    created[0].transport.emit('disconnected');
    assert.deepStrictEqual(rpc.abilities, {});
    assert.strictEqual(rpc.supports('FEATURE'), false);

    await nextConnected;
    assert.deepStrictEqual(rpc.abilities, { FEATURE: false });
    rpc.close();
  });

  it('CON-12: a 301 health response triggers recovery', async () => {
    const { rpc, created } = createRpc({
      healthCheckIdle: 10,
      healthCheckTimeout: 5,
      healthCheckRetries: 2,
      reconnectBaseDelay: 1000,
    });
    await rpc.connect();
    created[0].transport.healthOutcome = { errorCode: 301, resultCode: 500 };

    await waitForEvent(rpc, 'disconnected');
    assert.notStrictEqual(rpc.state, 'RUNNING');
    rpc.close();
  });

  it('CON-12: a non-success health response triggers recovery after the retries', async () => {
    const { rpc, created } = createRpc({
      healthCheckIdle: 10,
      healthCheckTimeout: 5,
      healthCheckRetries: 2,
      reconnectBaseDelay: 1000,
    });
    await rpc.connect();
    created[0].transport.healthOutcome = { errorCode: 500, resultCode: 500 };

    await waitForEvent(rpc, 'disconnected');
    assert.notStrictEqual(rpc.state, 'RUNNING');
    rpc.close();
  });

  it('CON-12: a successful health response keeps the connection running', async () => {
    const { rpc, created } = createRpc({
      healthCheckIdle: 10,
      healthCheckTimeout: 5,
      healthCheckRetries: 2,
    });
    await rpc.connect();

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.strictEqual(rpc.state, 'RUNNING');
    assert.ok(
      created[0].transport.requests.length > 0,
      'the idle connection should have received a health check',
    );
    rpc.close();
  });

  it('CON-12: a late health response after a connection change has no effect', async () => {
    let releaseHealth!: () => void;
    const healthGate = new Promise<void>((resolve) => {
      releaseHealth = resolve;
    });
    const { rpc, created } = createRpc({
      reconnectBaseDelay: 10,
      healthCheckIdle: 10,
      healthCheckTimeout: 1000,
      healthCheckRetries: 2,
    });
    await rpc.connect();
    created[0].transport.healthGate = healthGate;
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Force a new connection while the old health request is still pending.
    const nextConnected = waitForEvent(rpc, 'connected');
    created[0].transport.emit('disconnected', new Error('lost'));
    await nextConnected;
    const epoch = rpc.epoch;
    assert.strictEqual(rpc.state, 'RUNNING');

    releaseHealth();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(rpc.state, 'RUNNING');
    assert.strictEqual(rpc.epoch, epoch, 'a late result must not advance the new connection');
    rpc.close();
  });
});
