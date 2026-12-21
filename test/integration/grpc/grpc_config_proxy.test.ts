import * as assert from 'assert';
import * as crypto from 'crypto';
import { GrpcClient } from '../../../packages/client/src/remote/grpc_client';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';
import { RpcTransportClient } from '../../../packages/client/src/remote/rpc_transport_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';

const logger = console;

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeout = 15000,
  interval = 100,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      // Transient transport/read errors are retried until the deadline.
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const detail = lastError instanceof Error ? `; last error: ${lastError.message}` : '';
  throw new Error(`timed out after ${timeout}ms waiting for ${description}${detail}`);
}

describe('test/grpc_config_proxy.test.ts', () => {
  let connection: RpcClient;
  let transportClient: RpcTransportClient;
  let proxy: GrpcConfigProxy;
  const dataId = 'nodejs.grpc.config.test';
  const listenDataId = 'nodejs.grpc.listen.test';
  const group = 'DEFAULT_GROUP';

  before(async function () {
    this.timeout(10000);
    const common = normalizeCommonOptions({
      serverAddr: '127.0.0.1:8848',
      namespace: 'public',
      username: 'nacos',
      password: 'nacos',
    });
    const serverList = new ServerListProvider({ common, logger });
    connection = new RpcClient({
      common,
      module: 'config',
      logger,
      serverList,
      createGrpcClient: (server: string, authHeaders: Record<string, string>) => {
        const target = serverList.getGrpcTarget(server)!;
        return new GrpcClient({
          common,
          server: `${target.host}:${target.port}`,
          module: 'config',
          logger,
          authHeaders: () => authHeaders,
        });
      },
    });
    await connection.connect();
    transportClient = new RpcTransportClient(connection);
    proxy = new GrpcConfigProxy({
      transportClient,
      namespace: 'public',
      logger,
    });
  });

  after(async function () {
    for (const id of [dataId, listenDataId]) {
      try {
        await proxy.remove(id, group);
      } catch (_) {
        // best-effort cleanup
      }
    }
    proxy.close();
    connection.close();
  });

  it('should publish and get config via gRPC', async function () {
    this.timeout(20000);

    const published = await proxy.publishSingle(dataId, group, 'public', {
      content: 'grpc_test=hello',
    });
    assert(published === true, 'publish should return true');

    await waitUntil(
      async () => (await proxy.query(dataId, group))?.content === 'grpc_test=hello',
      'published content to be readable',
    );
    const record = await proxy.query(dataId, group);
    assert(
      record !== null && record.content === 'grpc_test=hello',
      `query should return published content, got: ${record ? record.content : record}`,
    );
  });

  it('should update config via gRPC', async function () {
    this.timeout(20000);

    const updated = await proxy.publishSingle(dataId, group, 'public', {
      content: 'grpc_test=updated',
    });
    assert(updated === true);

    await waitUntil(
      async () => (await proxy.query(dataId, group))?.content === 'grpc_test=updated',
      'updated content to be readable',
    );
    const record = await proxy.query(dataId, group);
    assert(
      record !== null && record.content === 'grpc_test=updated',
      `query should return updated content, got: ${record ? record.content : record}`,
    );
  });

  it('should remove config via gRPC', async function () {
    this.timeout(20000);

    const removed = await proxy.remove(dataId, group);
    assert(removed === true, 'remove should return true');

    await waitUntil(async () => {
      const record = await proxy.query(dataId, group);
      // 配置删除后服务端返回 CONFIG_NOT_FOUND(errorCode=300)，query 契约为 ServerConfigRecord|null，
      // not-found 归一为 null；兼容个别服务端 200+空串，二者都表示“无内容”。
      const content = record ? record.content : null;
      return content === '' || content === null;
    }, 'removed config to read back as empty or null');
  });

  it('should listen for config changes via gRPC', async function () {
    this.timeout(40000);

    // Publish initial config
    await proxy.publishSingle(listenDataId, group, 'public', { content: 'initial=value' });
    await waitUntil(
      async () => (await proxy.query(listenDataId, group))?.content === 'initial=value',
      'initial listen content to be readable',
    );

    const initial = await proxy.query(listenDataId, group);
    assert(initial !== null && initial.content === 'initial=value');

    // Listen for changes
    const changes: any[] = [];
    proxy.on('configChanged', (evt: any) => {
      if (evt.dataId === listenDataId) {
        changes.push(evt);
      }
    });

    try {
      const listenMd5 = crypto.createHash('md5').update('initial=value').digest('hex');
      await proxy.batchListen(
        [{ dataId: listenDataId, group, tenant: 'public', md5: listenMd5 }],
        true,
      );

      // Update config to trigger change notification
      await proxy.publishSingle(listenDataId, group, 'public', { content: 'updated=value' });
      await waitUntil(() => changes.length > 0, 'config change notification');

      assert(changes[0].dataId === listenDataId);
    } finally {
      try {
        await proxy.batchListen(
          [{ dataId: listenDataId, group, tenant: 'public', md5: '' }],
          false,
        );
      } catch (_) {
        // best-effort cleanup must not mask the test failure
      }
      try {
        await proxy.remove(listenDataId, group);
      } catch (_) {
        // best-effort cleanup must not mask the test failure
      }
    }
  });
});
