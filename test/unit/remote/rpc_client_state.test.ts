import * as assert from 'assert';
import { EventEmitter } from 'events';
import { RpcClient, RpcTransport } from '../../../packages/client/src/remote/rpc_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { PayloadCodec, Payload } from '../../../packages/client/src/remote/payload_codec';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';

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
  } = {},
) {
  const servers = options.servers || ['a:8848'];
  const common = normalizeCommonOptions({ serverAddr: servers.join(',') });
  const provider = new ServerListProvider({ common, logger });
  const created: Array<{ server: string; transport: FakeTransport }> = [];
  let failures = options.connectFailures || 0;

  const rpc = new RpcClient({
    common,
    module: 'naming',
    logger,
    serverList: provider,
    createGrpcClient: (server: string) => {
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
  return { rpc, provider, created };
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
