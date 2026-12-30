import * as assert from 'assert';
import { EventEmitter } from 'events';
import * as grpc from '@grpc/grpc-js';
import * as mm from 'mm';
import {
  defaultFactory,
  GrpcClient,
  GrpcChannel,
  GrpcChannelFactory,
  GrpcStream,
  GrpcClientOptions,
} from '../../../packages/client/src/remote/grpc_client';
import { PayloadCodec, Payload } from '../../../packages/client/src/remote/payload_codec';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosServerError,
} from '../../../packages/client/src/common/errors';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

class FakeStream extends EventEmitter implements GrpcStream {
  written: Payload[] = [];
  onWrite?: (payload: Payload) => void;

  write(payload: Payload): void {
    this.written.push(payload);
    this.onWrite?.(payload);
  }

  end(): void {}
}

class FakeChannel implements GrpcChannel {
  readonly stream = new FakeStream();
  readonly requests: Array<{ type: string; body: any; headers: Record<string, string> }> = [];
  serverCheckResponse: (codec: PayloadCodec) => Payload = (codec) =>
    codec.encode(
      {
        resultCode: 200,
        errorCode: 0,
        message: 'ok',
        requestId: 'server-check',
        connectionId: 'conn-1',
        supportAbilityNegotiation: false,
      },
      'ServerCheckResponse',
    );

  private readonly codec: PayloadCodec;

  constructor(codec: PayloadCodec) {
    this.codec = codec;
  }

  async request(payload: Payload): Promise<Payload> {
    const decoded = this.codec.decode(payload);
    this.requests.push({
      type: decoded.type,
      body: decoded.body,
      headers: payload.metadata.headers,
    });
    if (decoded.type === 'ServerCheckRequest') {
      return this.serverCheckResponse(this.codec);
    }
    return this.codec.encode({ resultCode: 200 }, 'ServerCheckResponse');
  }

  openStream(): GrpcStream {
    return this.stream;
  }

  close(): void {}
}

function createClient(overrides: Partial<GrpcClientOptions> = {}): {
  client: GrpcClient;
  channel: FakeChannel;
  codec: PayloadCodec;
} {
  const codec = new PayloadCodec();
  const channel = new FakeChannel(codec);
  const factory: GrpcChannelFactory = { create: () => channel };
  const client = new GrpcClient({
    common: normalizeCommonOptions({ serverAddr: '127.0.0.1:8848' }),
    server: '127.0.0.1:9848',
    module: 'naming',
    logger,
    factory,
    codec,
    serverCheckTimeout: 100,
    setupAckTimeout: 100,
    ...overrides,
  });
  return { client, channel, codec };
}

describe('test/unit/remote/grpc_client.test.ts', () => {
  it('completes the handshake and sends the setup fields', async () => {
    const { client, channel, codec } = createClient();
    const result = await client.connect();

    assert.strictEqual(result.connectionId, 'conn-1');
    assert.strictEqual(result.supportAbilityNegotiation, false);

    const setup = channel.stream.written.map((payload) => codec.decode(payload));
    assert.strictEqual(setup.length, 1);
    assert.strictEqual(setup[0].type, 'ConnectionSetupRequest');
    assert.ok(setup[0].body.clientVersion.startsWith('Nacos-Node-Client:v'));
    assert.strictEqual(setup[0].body.tenant, 'public');
    assert.deepStrictEqual(setup[0].body.labels, { source: 'sdk', module: 'naming' });
    assert.deepStrictEqual(setup[0].body.abilityTable, {});
    // Nacos only sends SetupAckRequest when the ability table is present on the wire.
    const rawSetup = JSON.parse(channel.stream.written[0].body.value.toString('utf8'));
    assert.deepStrictEqual(rawSetup.abilityTable, {});
    client.close();
  });

  it('waits for SetupAck when the server supports negotiation', async () => {
    const { client, channel, codec } = createClient();
    channel.serverCheckResponse = (c) =>
      c.encode(
        {
          resultCode: 200,
          connectionId: 'conn-2',
          supportAbilityNegotiation: true,
        },
        'ServerCheckResponse',
      );
    channel.stream.onWrite = (payload) => {
      if (codec.decode(payload).type === 'ConnectionSetupRequest') {
        setImmediate(() => {
          channel.stream.emit(
            'data',
            codec.encode(
              { requestId: 'ack-1', abilityTable: { SERVER_FUZZY_WATCH: true } },
              'SetupAckRequest',
            ),
          );
        });
      }
    };

    const result = await client.connect();
    assert.strictEqual(result.supportAbilityNegotiation, true);
    assert.deepStrictEqual(result.abilityTable, { SERVER_FUZZY_WATCH: true });
    client.close();
  });

  it('abandons the attempt when SetupAck does not arrive', async () => {
    const { client, channel } = createClient({ setupAckTimeout: 20 });
    channel.serverCheckResponse = (c) =>
      c.encode(
        { resultCode: 200, connectionId: 'conn-3', supportAbilityNegotiation: true },
        'ServerCheckResponse',
      );

    await assert.rejects(() => client.connect(), NacosConnectionError);
    client.close();
  });

  it('CON-02: close settles a pending SetupAck wait promptly', async () => {
    const { client, channel } = createClient({ setupAckTimeout: 5000 });
    channel.serverCheckResponse = (c) =>
      c.encode(
        { resultCode: 200, connectionId: 'conn-close', supportAbilityNegotiation: true },
        'ServerCheckResponse',
      );

    const pending = client.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const start = Date.now();
    client.close();

    await assert.rejects(pending, NacosConnectionError);
    assert(Date.now() - start < 500, 'close must not wait for the SetupAck timeout');
  });

  it('CON-02: a stream error settles a pending SetupAck wait', async () => {
    const { client, channel } = createClient({ setupAckTimeout: 5000 });
    channel.serverCheckResponse = (c) =>
      c.encode(
        { resultCode: 200, connectionId: 'conn-stream', supportAbilityNegotiation: true },
        'ServerCheckResponse',
      );

    const pending = client.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const start = Date.now();
    channel.stream.emit('error', new NacosConnectionError('stream lost'));

    await assert.rejects(pending, NacosConnectionError);
    assert(Date.now() - start < 500, 'a stream error must not wait for the SetupAck timeout');
  });

  it('maps a ServerCheck error response', async () => {
    const { client, channel } = createClient();
    channel.serverCheckResponse = (c) =>
      c.encode(
        {
          resultCode: 403,
          errorCode: 403,
          message: 'forbidden',
          requestId: 'server-check',
        },
        'ErrorResponse',
      );

    await assert.rejects(
      () => client.connect(),
      (error: unknown) =>
        error instanceof NacosAuthError &&
        error instanceof NacosServerError &&
        error.resultCode === 403 &&
        error.errorCode === 403 &&
        error.message.includes('forbidden'),
    );
    client.close();
  });

  it('CON-05: sends the auth headers on ServerCheck and setup', async () => {
    const { client, channel } = createClient({
      authHeaders: () => ({ accessToken: 'token-x' }),
    });
    await client.connect();

    assert.strictEqual(channel.requests[0].type, 'ServerCheckRequest');
    assert.strictEqual(channel.requests[0].headers.accessToken, 'token-x');
    assert.strictEqual(channel.stream.written[0].metadata.headers.accessToken, 'token-x');
    client.close();
  });

  it('CON-05: merges the current connection auth headers at send time', async () => {
    const { client, channel, codec } = createClient({
      authHeaders: () => ({ accessToken: 'token-live' }),
    });
    await client.connect();

    // The payload was encoded without headers (for example during a reconnect).
    await client.request(codec.encode({ requestId: 'hc-1' }, 'HealthCheckRequest'), 100);

    const sent = channel.requests.find((request) => request.type === 'HealthCheckRequest');
    assert(sent, 'the health check should reach the channel');
    assert.strictEqual(sent!.headers.accessToken, 'token-live');
    client.close();
  });

  it('acknowledges ConnectReset and ClientDetection', async () => {
    const { client, channel, codec } = createClient();
    await client.connect();
    const resets: Array<[string, string]> = [];
    client.on('connectReset', (body: { serverIp?: string; serverPort?: string }) =>
      resets.push([body.serverIp || '', body.serverPort || '']),
    );

    channel.stream.emit(
      'data',
      codec.encode(
        { requestId: 'reset-1', serverIp: '10.0.0.2', serverPort: '8848' },
        'ConnectResetRequest',
      ),
    );
    channel.stream.emit('data', codec.encode({ requestId: 'detect-1' }, 'ClientDetectionRequest'));

    const written = channel.stream.written.map((payload) => codec.decode(payload).type);
    assert(written.includes('ConnectResetResponse'));
    assert(written.includes('ClientDetectionResponse'));
    assert.deepStrictEqual(resets, [['10.0.0.2', '8848']]);
    client.close();
  });

  it('LC-07: unrefs the default gRPC unary request timeout timer', async () => {
    const timers: Array<{ ms: number; unrefed: boolean; unref(): void }> = [];
    mm(global, 'setTimeout', (callback: () => void, ms: number) => {
      const timer = {
        ms,
        unrefed: false,
        unref() {
          this.unrefed = true;
        },
      };
      timers.push(timer);
      return timer;
    });
    mm(global, 'clearTimeout', () => {});
    const codec = new PayloadCodec();
    let channel: GrpcChannel | undefined;
    try {
      channel = defaultFactory.create('127.0.0.1:1', grpc.credentials.createInsecure());
      const pending = channel
        .request(codec.encode({ requestId: 'timer-check' }, 'ServerCheckRequest'), 4321)
        .catch((error) => error);
      const timer = timers.find((entry) => entry.ms === 4321);
      assert.ok(timer);
      assert.strictEqual(timer.unrefed, true);
      channel.close();
      channel = undefined;
      await pending;
    } finally {
      channel?.close();
      mm.restore();
    }
  });
});
