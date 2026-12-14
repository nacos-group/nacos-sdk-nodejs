import * as assert from 'assert';
import { EventEmitter } from 'events';
import { RpcClient, RpcTransport } from '../../../packages/client/src/remote/rpc_client';
import { RpcTransportClient } from '../../../packages/client/src/remote/rpc_transport_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { PayloadCodec, Payload } from '../../../packages/client/src/remote/payload_codec';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { RuntimeAuth } from '../../../packages/client/src/auth/runtime_auth';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

class RecordingTransport extends EventEmitter implements RpcTransport {
  readonly requests: Payload[] = [];
  responseType = 'InstanceResponse';
  responseBody: any = { resultCode: 200 };
  private readonly codec = new PayloadCodec();

  async connect(): Promise<void> {}

  async request(payload: Payload): Promise<Payload> {
    this.requests.push(payload);
    const decoded = this.codec.decode(payload);
    return this.codec.encode(
      { requestId: decoded.body.requestId, ...this.responseBody },
      this.responseType,
    );
  }

  streamWrite(): void {}

  close(): void {}
}

describe('test/unit/remote/rpc_transport_client.test.ts', () => {
  it('AUTH-17: sends the runtime auth headers on every request', async () => {
    const common = normalizeCommonOptions({ serverAddr: 'a:8848' });
    const serverList = new ServerListProvider({ common, logger });
    const transport = new RecordingTransport();
    const auth: RuntimeAuth = {
      async login(servers: string[]) {
        return { server: servers[0], headers: { accessToken: 'token-a' } };
      },
    };
    const rpc = new RpcClient({
      common,
      module: 'config',
      logger,
      serverList,
      auth,
      createGrpcClient: () => transport,
      reconnectBaseDelay: 5000,
      reconnectMaxDelay: 5000,
      healthCheckIdle: 100000,
    });
    await rpc.connect();

    const transportClient = new RpcTransportClient(rpc);
    await transportClient.request({ dataId: 'd', group: 'g' }, 'ConfigQueryRequest');

    assert.strictEqual(transport.requests.length, 1);
    const decoded = new PayloadCodec().decode(transport.requests[0]);
    assert.strictEqual(decoded.type, 'ConfigQueryRequest');
    assert.deepStrictEqual(transport.requests[0].metadata.headers, { accessToken: 'token-a' });

    rpc.close();
  });

  it('P2: typed 401/403 marks the token stale for request and requestOnce', async () => {
    const common = normalizeCommonOptions({ serverAddr: 'a:8848' });
    const serverList = new ServerListProvider({ common, logger });
    const transport = new RecordingTransport();
    let staleMarks = 0;
    const auth: RuntimeAuth = {
      async login(servers: string[]) {
        return { server: servers[0], headers: { accessToken: 'token-a' } };
      },
      getHeaders() {
        return { accessToken: 'token-a' };
      },
      markTokenStale() {
        staleMarks += 1;
      },
    };
    const rpc = new RpcClient({
      common,
      module: 'config',
      logger,
      serverList,
      auth,
      createGrpcClient: () => transport,
      reconnectBaseDelay: 5000,
      reconnectMaxDelay: 5000,
      healthCheckIdle: 100000,
    });
    await rpc.connect();
    const transportClient = new RpcTransportClient(rpc);
    transport.responseType = 'ConfigQueryResponse';
    transport.responseBody = { resultCode: 500, errorCode: 403, message: 'forbidden' };

    const body = await transportClient.request({ dataId: 'd', group: 'g' }, 'ConfigQueryRequest');
    assert.strictEqual(body.errorCode, 403);
    assert.strictEqual(staleMarks, 1, 'a typed 403 must mark the token stale');

    const payload = new PayloadCodec().encode({ dataId: 'd', group: 'g' }, 'ConfigQueryRequest');
    await rpc.requestOnce(payload);
    assert.strictEqual(staleMarks, 2, 'requestOnce must mark a typed 403 as well');

    rpc.close();
  });

  it('AUTH-10 / AUTH-17: later requests use the refreshed token on the same connection', async () => {
    const common = normalizeCommonOptions({ serverAddr: 'a:8848' });
    const serverList = new ServerListProvider({ common, logger });
    const transport = new RecordingTransport();
    let token = 'token-before';
    const auth: RuntimeAuth = {
      async login(servers: string[]) {
        return { server: servers[0], headers: { accessToken: token } };
      },
      getHeaders() {
        return { accessToken: token };
      },
    };
    const rpc = new RpcClient({
      common,
      module: 'config',
      logger,
      serverList,
      auth,
      createGrpcClient: () => transport,
      reconnectBaseDelay: 5000,
      reconnectMaxDelay: 5000,
      healthCheckIdle: 100000,
    });
    await rpc.connect();
    const transportClient = new RpcTransportClient(rpc);

    await transportClient.request({ dataId: 'd', group: 'g' }, 'ConfigQueryRequest');
    token = 'token-after';
    await transportClient.request({ dataId: 'd', group: 'g' }, 'ConfigQueryRequest');

    assert.strictEqual(transport.requests.length, 2);
    assert.deepStrictEqual(transport.requests[0].metadata.headers, { accessToken: 'token-before' });
    assert.deepStrictEqual(transport.requests[1].metadata.headers, { accessToken: 'token-after' });

    rpc.close();
  });
});
