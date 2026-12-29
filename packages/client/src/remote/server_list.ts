import { EventEmitter } from 'events';
import * as urllib from 'urllib';
import { parseServerAddress } from '../address';
import { NacosLogger, NormalizedCommonOptions } from '../common/options';

export const DEFAULT_ENDPOINT_REFRESH_INTERVAL = 30000;

export type EndpointFetcher = (url: string) => Promise<string[]>;

export interface ServerListProviderOptions {
  common: NormalizedCommonOptions;
  logger: NacosLogger;
  fetch?: EndpointFetcher;
  refreshInterval?: number;
}

async function defaultFetcher(url: string): Promise<string[]> {
  const { status, data } = await urllib.request(url, { timeout: 3000, dataType: 'text' });
  if (status !== 200) {
    throw new Error(`address server ${url} returned HTTP ${status}`);
  }
  return String(data || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Provides the server list for a fixed address list or an address endpoint.
 * The endpoint mode refreshes the list every 30 seconds.
 */
export class ServerListProvider extends EventEmitter {
  private readonly common: NormalizedCommonOptions;
  private readonly logger: NacosLogger;
  private readonly fetcher: EndpointFetcher;
  private readonly refreshInterval: number;
  private servers: string[];
  private index = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: ServerListProviderOptions) {
    super();
    this.common = options.common;
    this.logger = options.logger;
    this.fetcher = options.fetch || defaultFetcher;
    this.refreshInterval = options.refreshInterval || DEFAULT_ENDPOINT_REFRESH_INTERVAL;
    this.servers = [...options.common.servers];
  }

  get mode(): 'endpoint' | 'serverAddr' {
    return this.common.mode;
  }

  get contextPath(): string {
    return this.common.contextPath;
  }

  getServers(): string[] {
    return [...this.servers];
  }

  getCurrent(): string | undefined {
    if (this.servers.length === 0) return undefined;
    return this.servers[this.index];
  }

  next(): string | undefined {
    if (this.servers.length === 0) return undefined;
    this.index = (this.index + 1) % this.servers.length;
    return this.getCurrent();
  }

  /** Prefers a server that is still in the list. */
  prefer(server: string): boolean {
    let index = this.servers.indexOf(server);
    if (index < 0) {
      const target = parseServerAddress(server);
      index = this.servers.findIndex((item) => {
        const candidate = parseServerAddress(item);
        return candidate.host === target.host && candidate.port === target.port;
      });
    }
    if (index < 0) return false;
    this.index = index;
    return true;
  }

  getGrpcTarget(server = this.getCurrent()): { host: string; port: number } | undefined {
    if (!server) return undefined;
    const { host, port } = parseServerAddress(server);
    return { host, port: port + this.common.grpcPortOffset };
  }

  getHttpBaseUrl(server = this.getCurrent()): string | undefined {
    if (!server) return undefined;
    const { host, port } = parseServerAddress(server);
    return `http://${host}:${port}/${this.common.contextPath}`;
  }

  async start(): Promise<void> {
    if (this.mode !== 'endpoint' || this.timer) return;
    // Install the refresh loop before the first fetch so a failed bootstrap does
    // not leave endpoint mode with no way to recover.
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.refreshInterval);
    this.timer.unref?.();
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.mode !== 'endpoint') return;
    const endpoint = (this.common.endpoint || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const url = `http://${endpoint}/${this.common.contextPath}/serverlist`;
    try {
      const servers = await this.fetcher(url);
      this.apply(servers);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn('[ServerListProvider] refresh failed: %s', err.message);
      // Node throws when 'error' is emitted with no listener. A refresh failure is
      // expected background behavior, so report it only when someone is listening.
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
    }
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private apply(next: string[]): void {
    const servers = next.map((server) => server.trim()).filter(Boolean);
    if (servers.length === 0) {
      throw new Error('address server returned an empty server list');
    }

    const current = this.getCurrent();
    this.servers = servers;

    if (current && !servers.includes(current)) {
      this.index = 0;
      this.emit('reconnect', current);
      return;
    }
    // Keep the identity of the connected server when the list only reorders.
    this.index = current ? servers.indexOf(current) : 0;
  }
}
