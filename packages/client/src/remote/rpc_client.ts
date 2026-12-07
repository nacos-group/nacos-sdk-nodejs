import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { NacosConnectionError, NacosTimeoutError } from '../common/errors';
import { NacosLogger, NormalizedCommonOptions } from '../common/options';
import { Payload, PayloadCodec } from './payload_codec';
import { ServerListProvider } from './server_list';

export type RpcClientState = 'STARTING' | 'RUNNING' | 'UNHEALTHY' | 'SHUTDOWN';

export interface RpcTransport extends EventEmitter {
  connect(): Promise<unknown>;
  request(payload: Payload, timeoutMs: number): Promise<Payload>;
  streamWrite(payload: Payload): void;
  close(): void;
  onServerPush?(type: string, handler: (request: any) => any): void;
  removeServerPushHandler?(type: string): void;
}

export interface RpcClientOptions {
  common: NormalizedCommonOptions;
  module: 'config' | 'naming';
  logger: NacosLogger;
  serverList: ServerListProvider;
  createGrpcClient: (server: string) => RpcTransport;
  codec?: PayloadCodec;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;
  healthCheckIdle?: number;
  healthCheckTimeout?: number;
  healthCheckRetries?: number;
}

const DEFAULT_RECONNECT_BASE_DELAY = 1000;
const DEFAULT_RECONNECT_MAX_DELAY = 60000;
const DEFAULT_HEALTH_CHECK_IDLE = 5000;
const DEFAULT_HEALTH_CHECK_TIMEOUT = 3000;
const DEFAULT_HEALTH_CHECK_RETRIES = 3;

/**
 * Owns the connection state machine, reconnect loop, epoch and health check.
 * Request retries are added on top of this in the request layer.
 */
export class RpcClient extends EventEmitter {
  private readonly options: RpcClientOptions;
  private readonly codec: PayloadCodec;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly healthCheckIdle: number;
  private readonly healthCheckTimeout: number;
  private readonly healthCheckRetries: number;

  private _state: RpcClientState = 'STARTING';
  private _epoch = 0;
  private transport: RpcTransport | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private healthChecking = false;
  private backoff: number;
  private lastActivity = 0;
  private preferredServer: string | undefined;

  constructor(options: RpcClientOptions) {
    super();
    this.options = options;
    this.codec = options.codec || new PayloadCodec();
    this.baseDelay = options.reconnectBaseDelay ?? DEFAULT_RECONNECT_BASE_DELAY;
    this.maxDelay = options.reconnectMaxDelay ?? DEFAULT_RECONNECT_MAX_DELAY;
    this.healthCheckIdle = options.healthCheckIdle ?? DEFAULT_HEALTH_CHECK_IDLE;
    this.healthCheckTimeout = options.healthCheckTimeout ?? DEFAULT_HEALTH_CHECK_TIMEOUT;
    this.healthCheckRetries = options.healthCheckRetries ?? DEFAULT_HEALTH_CHECK_RETRIES;
    this.backoff = this.baseDelay;
  }

  get state(): RpcClientState {
    return this._state;
  }

  get epoch(): number {
    return this._epoch;
  }

  get serverList(): ServerListProvider {
    return this.options.serverList;
  }

  async connect(): Promise<void> {
    if (this._state === 'SHUTDOWN') {
      throw new NacosConnectionError('RPC client is shut down');
    }
    this._state = 'STARTING';
    const server = this.options.serverList.getCurrent() || this.options.serverList.next();
    try {
      await this.attempt(server);
      this.enterRunning();
    } catch (error) {
      this._state = 'UNHEALTHY';
      this.scheduleReconnect();
      throw error;
    }
  }

  async request(payload: Payload, timeoutMs: number): Promise<Payload> {
    return this.requestOnce(payload, timeoutMs);
  }

  async requestOnce(payload: Payload, timeoutMs: number): Promise<Payload> {
    if (this._state !== 'RUNNING' || !this.transport) {
      throw new NacosConnectionError('RPC client is not running');
    }
    this.lastActivity = Date.now();
    return this.transport.request(payload, timeoutMs);
  }

  streamWrite(payload: Payload): void {
    if (this._state !== 'RUNNING' || !this.transport) {
      throw new NacosConnectionError('RPC client is not running');
    }
    this.lastActivity = Date.now();
    this.transport.streamWrite(payload);
  }

  onServerPush(type: string, handler: (request: any) => any): void {
    this.transport?.onServerPush?.(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.transport?.removeServerPushHandler?.(type);
  }

  close(): void {
    if (this._state === 'SHUTDOWN') return;
    this._state = 'SHUTDOWN';
    this.stopTimers();
    this.closeTransport();
    this.options.serverList.close();
    this.emit('closed');
  }

  private async attempt(server: string | undefined): Promise<void> {
    if (!server) {
      throw new NacosConnectionError('No server is available');
    }
    const transport = this.options.createGrpcClient(server);
    this.transport = transport;
    transport.on('disconnected', (error?: Error) => {
      if (this.transport === transport) this.handleTransportDisconnect(error);
    });
    transport.on('connectReset', (body: { serverIp?: string }) => {
      if (this.transport === transport) this.handleConnectReset(body);
    });
    transport.on('payload', (decoded: unknown) => this.emit('payload', decoded));
    transport.on('error', (error: unknown) => this.emitError(error));

    try {
      await transport.connect();
      this.lastActivity = Date.now();
    } catch (error) {
      if (this.transport === transport) this.closeTransport();
      throw error;
    }
  }

  private enterRunning(): void {
    this._state = 'RUNNING';
    this._epoch += 1;
    this.backoff = this.baseDelay;
    this.lastActivity = Date.now();
    this.startHealthCheck();
    this.emit('connected');
  }

  private handleTransportDisconnect(error?: Error): void {
    if (this._state === 'SHUTDOWN') return;
    this._state = 'UNHEALTHY';
    this._epoch += 1;
    this.stopHealthCheck();
    this.closeTransport();
    this.emit('disconnected', error);
    this.scheduleReconnect();
  }

  private handleConnectReset(body: { serverIp?: string }): void {
    if (body.serverIp && this.options.serverList.prefer(body.serverIp)) {
      this.preferredServer = body.serverIp;
    }
    this.handleTransportDisconnect();
  }

  private scheduleReconnect(): void {
    if (this._state === 'SHUTDOWN' || this.reconnectTimer) return;
    const delay = Math.min(this.backoff, this.maxDelay);
    this.backoff = Math.min(this.backoff * 2, this.maxDelay);
    this.emit('reconnecting', delay);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this._state === 'SHUTDOWN') return;
      const server = this.preferredServer || this.options.serverList.next();
      this.preferredServer = undefined;
      try {
        await this.attempt(server);
        this.enterRunning();
      } catch (error) {
        this.emitError(error);
        this.scheduleReconnect();
      }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startHealthCheck(): void {
    this.stopHealthCheck();
    const interval = Math.max(10, Math.floor(this.healthCheckIdle / 2));
    this.healthTimer = setInterval(() => {
      if (this._state !== 'RUNNING') return;
      if (Date.now() - this.lastActivity < this.healthCheckIdle) return;
      void this.checkHealth();
    }, interval);
    this.healthTimer.unref?.();
  }

  private stopHealthCheck(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  private async checkHealth(): Promise<void> {
    if (this.healthChecking || this._state !== 'RUNNING' || !this.transport) return;
    this.healthChecking = true;
    const payload = this.codec.encode({ requestId: randomUUID() }, 'HealthCheckRequest');
    try {
      for (let attempt = 0; attempt < this.healthCheckRetries; attempt += 1) {
        try {
          await this.transport.request(payload, this.healthCheckTimeout);
          this.lastActivity = Date.now();
          return;
        } catch (_error) {
          // Try the next health-check attempt.
        }
      }
      this.handleTransportDisconnect(new NacosTimeoutError('Nacos health check failed'));
    } finally {
      this.healthChecking = false;
    }
  }

  private closeTransport(): void {
    if (this.transport) {
      const transport = this.transport;
      this.transport = null;
      try {
        transport.close();
      } catch (_error) {
        // Ignore a transport that already closed.
      }
    }
  }

  private stopTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHealthCheck();
  }

  private emitError(error: unknown): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger.warn('[RpcClient] background error: %s', message);
    }
  }
}
