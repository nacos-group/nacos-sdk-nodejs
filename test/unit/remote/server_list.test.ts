import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import {
  ServerListProvider,
  EndpointFetcher,
} from '../../../packages/client/src/remote/server_list';
import { normalizeCommonOptions } from '../../../packages/client/src/common/options';

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function endpointProvider(fetcher: EndpointFetcher, interval = 30000): ServerListProvider {
  const common = normalizeCommonOptions({ endpoint: 'addr.example.com' });
  return new ServerListProvider({ common, logger, fetch: fetcher, refreshInterval: interval });
}

describe('test/unit/remote/server_list.test.ts', () => {
  it('keeps a fixed list and rotates through it', () => {
    const common = normalizeCommonOptions({ serverAddr: 'a:8848,b:8848' });
    const provider = new ServerListProvider({ common, logger });

    assert.deepStrictEqual(provider.getServers(), ['a:8848', 'b:8848']);
    assert.strictEqual(provider.getCurrent(), 'a:8848');
    assert.strictEqual(provider.next(), 'b:8848');
    assert.strictEqual(provider.next(), 'a:8848');
    assert.deepStrictEqual(provider.getGrpcTarget('a:8848'), { host: 'a', port: 9848 });
    assert.deepStrictEqual(provider.getGrpcTarget('a'), { host: 'a', port: 9848 });
    assert.strictEqual(provider.getHttpBaseUrl('a:8848'), 'http://a:8848/nacos');
  });

  it('prefers a named server that is still in the list', () => {
    const common = normalizeCommonOptions({ serverAddr: 'a:8848,b:8848' });
    const provider = new ServerListProvider({ common, logger });

    assert.strictEqual(provider.getCurrent(), 'a:8848');
    assert.strictEqual(provider.prefer('b:8848'), true);
    assert.strictEqual(provider.getCurrent(), 'b:8848');
    assert.strictEqual(provider.prefer('missing:8848'), false);
    assert.strictEqual(provider.getCurrent(), 'b:8848');
  });

  it('prefers a listed server by matching host and port', () => {
    const common = normalizeCommonOptions({ serverAddr: 'a,b' });
    const provider = new ServerListProvider({ common, logger });

    assert.strictEqual(provider.prefer('b:8848'), true);
    assert.strictEqual(provider.getCurrent(), 'b');
    assert.strictEqual(provider.prefer('b:9848'), false);
    assert.strictEqual(provider.getCurrent(), 'b');
  });

  it('applies grpcPortOffset and contextPath normalization', () => {
    const common = normalizeCommonOptions({
      serverAddr: 'a:8848',
      grpcPortOffset: 500,
      contextPath: '/custom/',
    });
    const provider = new ServerListProvider({ common, logger });

    assert.deepStrictEqual(provider.getGrpcTarget('a:8848'), { host: 'a', port: 9348 });
    assert.strictEqual(provider.getHttpBaseUrl('a:8848'), 'http://a:8848/custom');
  });

  it('fetches the endpoint list and refreshes it', async () => {
    const calls: string[] = [];
    let list = ['a:8848', 'b:8848'];
    const provider = endpointProvider(async (url) => {
      calls.push(url);
      return list;
    });

    await provider.start();
    assert.deepStrictEqual(provider.getServers(), ['a:8848', 'b:8848']);
    assert.strictEqual(calls[0], 'http://addr.example.com/nacos/serverlist');

    list = ['c:8848'];
    await provider.refresh();
    assert.deepStrictEqual(provider.getServers(), ['c:8848']);
    provider.close();
  });

  it('keeps the previous list and emits an error when a refresh fails', async () => {
    let fail = false;
    const provider = endpointProvider(async () => {
      if (fail) {
        throw new Error('address server down');
      }
      return ['a:8848'];
    });

    await provider.refresh();
    fail = true;
    let error: Error | undefined;
    provider.on('error', (err) => {
      error = err;
    });
    await provider.refresh();

    assert.deepStrictEqual(provider.getServers(), ['a:8848']);
    assert.strictEqual(error?.message, 'address server down');
    provider.close();
  });

  it('CON-07: survives a failed first refresh and keeps refreshing without an error listener', async () => {
    let calls = 0;
    const provider = endpointProvider(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('address server down');
      }
      return ['a:8848'];
    }, 10);

    await provider.start();
    assert.deepStrictEqual(provider.getServers(), []);

    const deadline = Date.now() + 1000;
    while (provider.getServers().length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepStrictEqual(provider.getServers(), ['a:8848']);
    provider.close();
  });

  it('CON-07: preserves the connected server across a reorder and detects its removal', async () => {
    let list = ['a:8848', 'b:8848'];
    const provider = endpointProvider(async () => list);
    await provider.refresh();
    assert.strictEqual(provider.getCurrent(), 'a:8848');

    list = ['b:8848', 'a:8848'];
    await provider.refresh();
    assert.strictEqual(
      provider.getCurrent(),
      'a:8848',
      'reordering must keep the connected server',
    );

    const reconnects: string[] = [];
    provider.on('reconnect', (server: string) => reconnects.push(server));
    list = ['b:8848'];
    await provider.refresh();

    assert.deepStrictEqual(reconnects, ['a:8848']);
    assert.strictEqual(provider.getCurrent(), 'b:8848');
    provider.close();
  });

  it('emits reconnect when a refresh removes the current server', async () => {
    let list = ['a:8848', 'b:8848'];
    const provider = endpointProvider(async () => list);
    await provider.refresh();

    const reconnects: string[] = [];
    provider.on('reconnect', (server: string) => reconnects.push(server));

    list = ['b:8848'];
    await provider.refresh();

    assert.deepStrictEqual(reconnects, ['a:8848']);
    assert.deepStrictEqual(provider.getServers(), ['b:8848']);
    provider.close();
  });

  it('does not reconnect when the current server moved before the refresh applied', async () => {
    let resolveFetch: ((servers: string[]) => void) | undefined;
    let first = true;
    const provider = endpointProvider(() => {
      if (first) {
        first = false;
        return Promise.resolve(['a:8848', 'b:8848']);
      }
      return new Promise<string[]>((resolve) => {
        resolveFetch = resolve;
      });
    });

    await provider.refresh();
    const refresh = provider.refresh();
    assert.strictEqual(provider.next(), 'b:8848');
    resolveFetch!(['b:8848']);

    const reconnects: string[] = [];
    provider.on('reconnect', (server: string) => reconnects.push(server));
    await refresh;

    assert.deepStrictEqual(reconnects, []);
    assert.deepStrictEqual(provider.getServers(), ['b:8848']);
    provider.close();
  });

  it('CON-07: rejects a non-200 endpoint response and keeps the previous list', async () => {
    let status = 200;
    let body = 'a:8848\n';
    const server = http.createServer((_req, res) => {
      res.statusCode = status;
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const common = normalizeCommonOptions({ endpoint: `127.0.0.1:${port}` });
    const provider = new ServerListProvider({ common, logger });
    try {
      await provider.refresh();
      assert.deepStrictEqual(provider.getServers(), ['a:8848']);

      status = 500;
      body = 'b:8848\n';
      const errors: Error[] = [];
      provider.on('error', (err) => errors.push(err));
      await provider.refresh();

      assert.deepStrictEqual(provider.getServers(), ['a:8848']);
      assert.strictEqual(errors.length, 1);
    } finally {
      provider.close();
      server.close();
    }
  });

  it('reconnects when the refresh applies before the caller moves on', async () => {
    let list = ['a:8848', 'b:8848'];
    const provider = endpointProvider(async () => list);
    await provider.refresh();
    list = ['b:8848'];

    const reconnects: string[] = [];
    provider.on('reconnect', (server: string) => reconnects.push(server));
    await provider.refresh();
    provider.next();

    assert.deepStrictEqual(reconnects, ['a:8848']);
    assert.deepStrictEqual(provider.getServers(), ['b:8848']);
    provider.close();
  });
});
