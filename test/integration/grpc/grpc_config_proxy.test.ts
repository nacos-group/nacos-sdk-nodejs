import * as assert from 'assert';
import { GrpcClient } from '../../../packages/client/src/remote/grpc_client';
import { RpcClient } from '../../../packages/client/src/remote/rpc_client';
import { RpcTransportClient } from '../../../packages/client/src/remote/rpc_transport_client';
import { ServerListProvider } from '../../../packages/client/src/remote/server_list';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';
import { GrpcConfigProxy } from '../../../packages/client/src/config/grpc_config_proxy';

const { sleep } = require('mz-modules');
const logger = console;

describe('test/grpc_config_proxy.test.ts', () => {
  let connection: RpcClient;
  let transportClient: RpcTransportClient;
  let proxy: GrpcConfigProxy;
  const dataId = 'nodejs.grpc.config.test';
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
    await sleep(500);
    transportClient = new RpcTransportClient(connection);
    proxy = new GrpcConfigProxy({
      transportClient,
      namespace: 'public',
      logger,
    });
  });

  after(async function () {
    try {
      await proxy.remove(dataId, group);
    } catch (_) {
      // best-effort cleanup
    }
    proxy.close();
    connection.close();
  });

  it('should publish and get config via gRPC', async function () {
    this.timeout(10000);

    const published = await proxy.publishSingle(dataId, group, 'public', {
      content: 'grpc_test=hello',
    });
    assert(published === true, 'publish should return true');

    await sleep(500);

    const content = await proxy.getConfig(dataId, group);
    assert(
      content === 'grpc_test=hello',
      `getConfig should return published content, got: ${content}`,
    );
  });

  it('should update config via gRPC', async function () {
    this.timeout(10000);

    const updated = await proxy.publishSingle(dataId, group, 'public', {
      content: 'grpc_test=updated',
    });
    assert(updated === true);

    await sleep(500);

    const content = await proxy.getConfig(dataId, group);
    assert(
      content === 'grpc_test=updated',
      `getConfig should return updated content, got: ${content}`,
    );
  });

  it('should remove config via gRPC', async function () {
    this.timeout(10000);

    const removed = await proxy.remove(dataId, group);
    assert(removed === true, 'remove should return true');

    await sleep(500);

    const content = await proxy.getConfig(dataId, group);
    // 配置删除后服务端返回 CONFIG_NOT_FOUND(errorCode=300)，getConfig 契约为 string|null，
    // not-found 归一为 null；兼容个别服务端 200+空串，二者都表示“无内容”。
    assert(
      content === '' || content === null,
      `getConfig after remove should return empty or null (config-not-found), got: ${content}`,
    );
  });

  it('should listen for config changes via gRPC', async function () {
    this.timeout(30000);
    const listenDataId = 'nodejs.grpc.listen.test';

    // Publish initial config
    await proxy.publishSingle(listenDataId, group, 'public', { content: 'initial=value' });
    await sleep(500);

    // Get initial MD5
    const initial = await proxy.getConfig(listenDataId, group);
    assert(initial === 'initial=value');

    // Listen for changes
    const changes: any[] = [];
    proxy.on('configChanged', (evt: any) => {
      if (evt.dataId === listenDataId) {
        changes.push(evt);
      }
    });

    const crypto = require('crypto');
    const md5 = crypto.createHash('md5').update('initial=value').digest('hex');
    await proxy.addListener(listenDataId, group, md5);
    console.log('[TEST] listener added with md5:', md5);

    await sleep(1000);

    // Update config to trigger change notification
    await proxy.publishSingle(listenDataId, group, 'public', { content: 'updated=value' });
    console.log('[TEST] config updated, waiting for push...');

    await sleep(5000);

    console.log('[TEST] config changes received:', changes.length);
    assert(
      changes.length > 0,
      `Should receive at least 1 config change event, got: ${changes.length}`,
    );
    assert(changes[0].dataId === listenDataId);

    // Cleanup
    await proxy.removeListener(listenDataId, group);
    await proxy.remove(listenDataId, group);
  });
});
