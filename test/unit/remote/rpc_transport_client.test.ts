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
  private readonly codec = new PayloadCodec();

  async connect(): Promise<void> {}

  async request(payload: Payload): Promise<Payload> {
    this.requests.push(payload);
    const decoded = this.codec.decode(payload);
    return this.codec.encode(
      { requestId: decoded.body.requestId, resultCode: 200 },
      'InstanceResponse',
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
      async login() {
        return { accessToken: 'token-a' };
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
});
