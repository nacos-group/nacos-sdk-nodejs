import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosErrorCode,
  NacosServerError,
  NacosTimeoutError,
} from '../common/errors';
import { NacosLogger, NormalizedCommonOptions } from '../common/options';
import { NacosRuntimeAuth, RuntimeAuth } from '../auth/runtime_auth';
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
  auth?: RuntimeAuth;
  createGrpcClient: (server: string, authHeaders: Record<string, string>) => RpcTransport;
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
const MAX_ATTEMPTS = 4;

/**
 * Owns the connection state machine, reconnect loop, epoch and health check.
 * Request retries are added on top of this in the request layer.
 */
export class RpcClient extends EventEmitter {
  private readonly options: RpcClientOptions;
  private readonly codec: PayloadCodec;
  private readonly auth: RuntimeAuth;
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
  private currentAuthHeaders: Record<string, string> = {};
  private readonly serverPushHandlers = new Map<string, (request: any) => any>();
  private readonly onServerListReconnect = (): void => {
    if (this._state === 'SHUTDOWN' || this._state === 'UNHEALTHY') return;
    this.handleTransportDisconnect(
      new NacosConnectionError('current server was removed from the server list'),
    );
  };
  private readonly onServerListError = (error: unknown): void => this.emitError(error);

  constructor(options: RpcClientOptions) {
    super();
    this.options = options;
    this.codec = options.codec || new PayloadCodec();
    this.auth =
      options.auth || new NacosRuntimeAuth({ common: options.common, logger: options.logger });
    this.baseDelay = options.reconnectBaseDelay ?? DEFAULT_RECONNECT_BASE_DELAY;
    this.maxDelay = options.reconnectMaxDelay ?? DEFAULT_RECONNECT_MAX_DELAY;
    this.healthCheckIdle = options.healthCheckIdle ?? DEFAULT_HEALTH_CHECK_IDLE;
    this.healthCheckTimeout = options.healthCheckTimeout ?? DEFAULT_HEALTH_CHECK_TIMEOUT;
    this.healthCheckRetries = options.healthCheckRetries ?? DEFAULT_HEALTH_CHECK_RETRIES;
    this.backoff = this.baseDelay;
    this.options.serverList.on('reconnect', this.onServerListReconnect);
    this.options.serverList.on('error', this.onServerListError);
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

  get requestTimeout(): number {
    return this.options.common.requestTimeout;
  }

  /** Headers from the login of the current connection. */
  getAuthHeaders(): Record<string, string> {
    return this.currentAuthHeaders;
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
      if (error instanceof NacosAuthError) {
        // Rejected credentials will not recover by retrying and can lock the account.
        this.close();
        throw error;
      }
      this._state = 'UNHEALTHY';
      this.scheduleReconnect();
      throw error;
    }
  }

  async request(
    payload: Payload,
    timeoutMs: number = this.options.common.requestTimeout,
  ): Promise<Payload> {
    const start = Date.now();
    const budget = this.options.common.requestTimeout;
    let sentAny = false;
    let lastKind: 'none' | 'server' | 'transport' = 'none';
    let lastServerBody: any;
    let lastError: unknown;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (this._state === 'SHUTDOWN') {
        throw new NacosConnectionError('RPC client is shut down');
      }
      if (attempt > 0 && budget > 0 && Date.now() - start >= budget) break;

      if (this._state !== 'RUNNING' || !this.transport) {
        const remaining = budget > 0 ? budget - (Date.now() - start) : Math.max(timeoutMs, 1);
        if (remaining <= 0) {
          lastKind = 'none';
          lastError = new NacosConnectionError('RPC client is not running');
          break;
        }
        await this.waitForRunning(remaining);
        if (this._state !== 'RUNNING' || !this.transport) {
          lastKind = 'none';
          lastError = new NacosConnectionError('RPC client is not running');
          continue;
        }
      }

      try {
        const response = await this.transport.request(payload, timeoutMs);
        const decoded = this.codec.decode(response);
        if (decoded.type !== 'ErrorResponse') {
          this.lastActivity = Date.now();
          return response;
        }
        sentAny = true;
        lastKind = 'server';
        lastServerBody = decoded.body;
        lastError = this.toServerError(decoded.body);
        if (decoded.body.errorCode === 301) {
          await this.recoverFromUnregister();
        }
      } catch (error) {
        if (!(error instanceof NacosConnectionError)) {
          sentAny = true;
        }
        lastKind = 'transport';
        lastError = error;
      }
    }

    throw this.finalError(sentAny, lastKind, lastServerBody, lastError);
  }

  async requestOnce(
    payload: Payload,
    timeoutMs: number = this.options.common.requestTimeout,
  ): Promise<Payload> {
    if (this._state !== 'RUNNING' || !this.transport) {
      throw new NacosConnectionError('RPC client is not running');
    }
    try {
      const response = await this.transport.request(payload, timeoutMs);
      const decoded = this.codec.decode(response);
      if (decoded.type !== 'ErrorResponse') {
        this.lastActivity = Date.now();
        return response;
      }
      throw this.toServerError(decoded.body);
    } catch (error) {
      if (error instanceof NacosServerError || error instanceof NacosConnectionError) {
        throw error;
      }
      throw new NacosTimeoutError('request result is unknown', {
        code: NacosErrorCode.CONNECTION_LOST,
        cause: error,
      });
    }
  }

  streamWrite(payload: Payload): void {
    if (this._state !== 'RUNNING' || !this.transport) {
      throw new NacosConnectionError('RPC client is not running');
    }
    this.lastActivity = Date.now();
    this.transport.streamWrite(payload);
  }

  onServerPush(type: string, handler: (request: any) => any): void {
    this.serverPushHandlers.set(type, handler);
    this.transport?.onServerPush?.(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.serverPushHandlers.delete(type);
    this.transport?.removeServerPushHandler?.(type);
  }

  private waitForRunning(timeoutMs: number): Promise<void> {
    if (this._state === 'RUNNING') return Promise.resolve();
    return new Promise((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.off('connected', onConnected);
        this.off('closed', onClosed);
      };
      const onConnected = (): void => {
        cleanup();
        resolve();
      };
      const onClosed = (): void => {
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, timeoutMs);
      timer.unref?.();
      this.once('connected', onConnected);
      this.once('closed', onClosed);
    });
  }

  private async recoverFromUnregister(): Promise<void> {
    if (this._state === 'SHUTDOWN') return;
    this._state = 'UNHEALTHY';
    this._epoch += 1;
    this.stopHealthCheck();
    this.closeTransport();
    this.emit('disconnected', new NacosServerError('UN_REGISTER 301'));
    const server = this.options.serverList.next();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(
        resolve,
        Math.min(100, Math.max(1, this.options.common.requestTimeout / 3)),
      );
      timer.unref?.();
    });
    if (this.state === 'SHUTDOWN') return;
    try {
      await this.attempt(server);
      this.enterRunning();
    } catch (error) {
      this.handleAttemptFailure(error);
    }
  }

  private handleAttemptFailure(error: unknown): void {
    this.emitError(error);
    if (error instanceof NacosAuthError) {
      this.close();
      return;
    }
    this.scheduleReconnect();
  }

  private toServerError(body: any): NacosServerError {
    const message = `Nacos server rejected the request: resultCode=${body.resultCode}, errorCode=${body.errorCode}, message=${body.message || ''}`;
    const options = { resultCode: body.resultCode, errorCode: body.errorCode };
    if (
      body.resultCode === 401 ||
      body.resultCode === 403 ||
      body.errorCode === 401 ||
      body.errorCode === 403
    ) {
      return new NacosAuthError(message, options);
    }
    return new NacosServerError(message, options);
  }

  private finalError(
    sentAny: boolean,
    lastKind: 'none' | 'server' | 'transport',
    lastServerBody: any,
    lastError: unknown,
  ): Error {
    if (lastKind === 'server' && lastServerBody) {
      return this.toServerError(lastServerBody);
    }
    if (sentAny) {
      return new NacosTimeoutError('request result is unknown after retries', {
        code: NacosErrorCode.CONNECTION_LOST,
        cause: lastError,
      });
    }
    return new NacosConnectionError('request was not sent', { cause: lastError });
  }

  close(): void {
    if (this._state === 'SHUTDOWN') return;
    this._state = 'SHUTDOWN';
    this.stopTimers();
    this.closeTransport();
    this.options.serverList.removeListener('reconnect', this.onServerListReconnect);
    this.options.serverList.removeListener('error', this.onServerListError);
    this.options.serverList.close();
    this.emit('closed');
  }

  private async attempt(server: string | undefined): Promise<void> {
    if (!server) {
      throw new NacosConnectionError('No server is available');
    }
    const authHeaders = await this.auth.login(server);
    this.currentAuthHeaders = authHeaders;
    const transport = this.options.createGrpcClient(server, authHeaders);
    this.transport = transport;
    transport.on('disconnected', (error?: Error) => {
      if (this.transport === transport) this.handleTransportDisconnect(error);
    });
    transport.on('connectReset', (body: { serverIp?: string }) => {
      if (this.transport === transport) this.handleConnectReset(body);
    });
    transport.on('payload', (decoded: unknown) => this.emit('payload', decoded));
    transport.on('error', (error: unknown) => this.emitError(error));
    for (const [type, handler] of this.serverPushHandlers) {
      transport.onServerPush?.(type, handler);
    }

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
        this.handleAttemptFailure(error);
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
    this.currentAuthHeaders = {};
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
