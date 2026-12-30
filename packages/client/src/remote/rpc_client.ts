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
import type { ShutdownSignal } from '../common/shutdown';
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
  /** Stops new attempts and retries as soon as public close starts. */
  shutdownSignal?: ShutdownSignal;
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

interface ConnectResetPayload {
  serverIp?: string;
  serverPort?: string;
}

function hasExplicitPort(serverIp: string): boolean {
  const address = serverIp.replace(/^https?:\/\//, '').split('/')[0];
  if (address.startsWith('[')) {
    return /^\[[^\]]+\]:\d+$/.test(address);
  }
  return /^[^:]+:\d+$/.test(address);
}

function connectResetTarget(body: ConnectResetPayload): string | undefined {
  const serverIp = typeof body.serverIp === 'string' ? body.serverIp.trim() : '';
  if (!serverIp) return undefined;
  const serverPort = typeof body.serverPort === 'string' ? body.serverPort.trim() : '';
  if (!serverPort || hasExplicitPort(serverIp)) return serverIp;
  return `${serverIp}:${serverPort}`;
}

/**
 * Owns the connection state machine, reconnect loop, epoch and health check.
 * Request retries are added on top of this in the request layer.
 */
export class RpcClient extends EventEmitter {
  private readonly options: RpcClientOptions;
  private readonly codec: PayloadCodec;
  private readonly auth: RuntimeAuth;
  private readonly shutdownSignal?: ShutdownSignal;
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
  /** Invalidates in-flight connection work after close or a connection change. */
  private generation = 0;
  private recoveryPromise: Promise<void> | null = null;
  private connectionAbilities: Record<string, boolean> = {};
  /** The reason the client stopped, so later callers see the original failure. */
  private shutdownError: Error | undefined;
  private readonly serverPushHandlers = new Map<string, (request: any, epoch: number) => any>();
  /** Maps each transport connection to the epoch it entered RUNNING with. */
  private readonly transportEpochs = new WeakMap<RpcTransport, number>();
  private readonly pendingUnary = new Set<(error: Error) => void>();
  private readonly onServerListReconnect = (): void => {
    if (this.isShutdownRequested() || this._state === 'UNHEALTHY') return;
    this.handleTransportDisconnect(
      new NacosConnectionError('current server was removed from the server list'),
    );
  };
  private readonly onServerListError = (error: unknown): void => this.emitError(error);
  private readonly onAuthError = (error: unknown): void => this.emitError(error);

  constructor(options: RpcClientOptions) {
    super();
    this.options = options;
    this.codec = options.codec || new PayloadCodec();
    this.shutdownSignal = options.shutdownSignal;
    this.auth =
      options.auth ||
      new NacosRuntimeAuth({
        common: options.common,
        logger: options.logger,
        getServers: () => this.options.serverList.getServers(),
      });
    this.auth.on?.('error', this.onAuthError);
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

  /** The error that stopped the client, when it was stopped by a failure. */
  getShutdownError(): Error | undefined {
    return this.shutdownError;
  }

  private isShutdownRequested(): boolean {
    return this._state === 'SHUTDOWN' || this.shutdownSignal?.stopped === true;
  }

  private shutdownFailure(): Error {
    return this.shutdownError ?? new NacosConnectionError('RPC client is shut down');
  }

  /** Headers for the current connection and the targeted resource. */
  getAuthHeaders(requestType?: string, body?: any): Record<string, string> {
    if (this.auth.getHeaders) {
      return this.auth.getHeaders(this.options.module, requestType, body);
    }
    return this.currentAuthHeaders;
  }

  /** Abilities the current connection negotiated. Reset on every connection change. */
  get abilities(): Record<string, boolean> {
    return { ...this.connectionAbilities };
  }

  /** UNKNOWN is never treated as support. */
  supports(ability: string): boolean {
    return this.connectionAbilities[ability] === true;
  }

  async connect(): Promise<void> {
    if (this.isShutdownRequested()) {
      throw this.shutdownFailure();
    }
    this._state = 'STARTING';
    const generation = this.nextGeneration();
    const server = this.options.serverList.getCurrent() || this.options.serverList.next();
    try {
      await this.attempt(server, generation);
      if (!this.isCurrentGeneration(generation)) {
        throw new NacosConnectionError('RPC client is shut down');
      }
      this.enterRunning(generation);
    } catch (error) {
      if (error instanceof NacosAuthError) {
        // Rejected credentials will not recover by retrying and can lock the account.
        this.close(error);
        throw error;
      }
      if (!this.isCurrentGeneration(generation)) {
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
    const { response } = await this.requestWithEpoch(payload, timeoutMs);
    return response;
  }

  /**
   * Sends a request and returns the connection epoch that served the successful
   * attempt. Callers compare it with the current epoch before confirming state.
   */
  async requestWithEpoch(
    payload: Payload,
    timeoutMs: number = this.options.common.requestTimeout,
  ): Promise<{ response: Payload; epoch: number }> {
    const start = Date.now();
    const budget = timeoutMs;
    let sentAny = false;
    let lastKind: 'none' | 'server' | 'transport' = 'none';
    let lastServerBody: any;
    let lastError: unknown;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (this.isShutdownRequested()) {
        throw this.shutdownFailure();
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
        // waitForRunning also resolves on 'closed', which narrows only at runtime.
        if (this.isShutdownRequested()) {
          throw this.shutdownFailure();
        }
        if (this._state !== 'RUNNING' || !this.transport) {
          lastKind = 'none';
          lastError = new NacosConnectionError('RPC client is not running');
          continue;
        }
      }

      const transport = this.transport;
      const attemptEpoch = this._epoch;
      try {
        const response = await this.requestOnTransport(transport, payload, timeoutMs);
        this.throwIfShutdown();
        const decoded = this.codec.decode(response);
        const isCurrent = this.isCurrentTransport(transport, attemptEpoch);
        if (isCurrent) {
          this.markAuthFailure(decoded.body);
        }
        if (decoded.type !== 'ErrorResponse') {
          if (isCurrent) {
            this.lastActivity = Date.now();
          }
          return { response, epoch: attemptEpoch };
        }
        sentAny = true;
        lastKind = 'server';
        lastServerBody = decoded.body;
        lastError = this.toServerError(decoded.body);
        if (isCurrent && decoded.body.errorCode === 301) {
          // Recover in the background; the foreground loop only waits within
          // its remaining budget. Concurrent 301s share one recovery.
          void this.startRecovery(lastError, timeoutMs);
        }
      } catch (error) {
        this.throwIfShutdown();
        if (error instanceof NacosAuthError) {
          // Local rejection before the attempt is sent, for example a token that
          // was rejected by a refresh. Retrying cannot recover it.
          throw error;
        }
        if (!(error instanceof NacosConnectionError)) {
          sentAny = true;
        }
        lastKind = 'transport';
        lastError = error;
      }
    }

    if (this.isShutdownRequested()) {
      throw this.shutdownFailure();
    }
    throw this.finalError(sentAny, lastKind, lastServerBody, lastError);
  }

  async requestOnce(
    payload: Payload,
    timeoutMs: number = this.options.common.requestTimeout,
  ): Promise<Payload> {
    if (this.isShutdownRequested()) {
      throw this.shutdownFailure();
    }
    if (this._state !== 'RUNNING' || !this.transport) {
      throw new NacosConnectionError('RPC client is not running');
    }
    const transport = this.transport;
    const attemptEpoch = this._epoch;
    try {
      const response = await this.requestOnTransport(transport, payload, timeoutMs);
      this.throwIfShutdown();
      const decoded = this.codec.decode(response);
      const isCurrent = this.isCurrentTransport(transport, attemptEpoch);
      if (isCurrent) {
        this.markAuthFailure(decoded.body);
      }
      if (decoded.type !== 'ErrorResponse') {
        if (isCurrent) {
          this.lastActivity = Date.now();
        }
        return response;
      }
      throw this.toServerError(decoded.body);
    } catch (error) {
      if (this.isShutdownRequested()) {
        throw this.shutdownFailure();
      }
      if (error instanceof NacosServerError || error instanceof NacosConnectionError) {
        throw error;
      }
      throw new NacosTimeoutError('request result is unknown', {
        code: NacosErrorCode.CONNECTION_LOST,
        cause: error,
      });
    }
  }

  private throwIfShutdown(): void {
    if (this.isShutdownRequested()) {
      throw this.shutdownFailure();
    }
  }

  private isCurrentTransport(transport: RpcTransport, epoch: number): boolean {
    return this._state === 'RUNNING' && this.transport === transport && this._epoch === epoch;
  }

  /** Close settles unary calls even when the underlying transport never responds. */
  private requestOnTransport(
    transport: RpcTransport,
    payload: Payload,
    timeoutMs: number,
  ): Promise<Payload> {
    let rejectPending!: (error: Error) => void;
    return new Promise<Payload>((resolve, reject) => {
      rejectPending = reject;
      this.pendingUnary.add(rejectPending);
      try {
        transport.request(payload, timeoutMs).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    }).finally(() => {
      this.pendingUnary.delete(rejectPending);
    });
  }

  streamWrite(payload: Payload): void {
    if (this.isShutdownRequested()) {
      throw this.shutdownFailure();
    }
    if (this._state !== 'RUNNING' || !this.transport) {
      throw new NacosConnectionError('RPC client is not running');
    }
    this.lastActivity = Date.now();
    this.transport.streamWrite(payload);
  }

  onServerPush(type: string, handler: (request: any, epoch?: number) => any): void {
    const stored = (request: any, epoch: number): any => handler(request, epoch);
    this.serverPushHandlers.set(type, stored);
    if (this.transport) {
      this.transport.onServerPush?.(type, this.bindServerPush(this.transport, stored));
    }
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

  private nextGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  private isCurrentGeneration(generation: number): boolean {
    return !this.isShutdownRequested() && this.generation === generation;
  }

  /**
   * Starts one guarded background recovery (for 301 or a failed health check).
   * Concurrent callers share the same in-flight recovery.
   */
  private startRecovery(
    reason: unknown,
    timeoutMs: number = this.options.common.requestTimeout,
  ): Promise<void> {
    if (this.isShutdownRequested()) return Promise.resolve();
    if (this.recoveryPromise) return this.recoveryPromise;

    const generation = this.nextGeneration();
    this._state = 'UNHEALTHY';
    this._epoch += 1;
    this.connectionAbilities = {};
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHealthCheck();
    this.closeTransport();
    this.emit('disconnected', reason);
    const server = this.options.serverList.next();
    const delay = timeoutMs > 0 ? Math.min(100, Math.max(1, timeoutMs / 3)) : 0;

    const recovery = (async () => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
      });
      if (!this.isCurrentGeneration(generation)) return;
      try {
        await this.attempt(server, generation);
        this.enterRunning(generation);
      } catch (error) {
        this.handleAttemptFailure(error);
      }
    })().finally(() => {
      if (this.recoveryPromise === recovery) {
        this.recoveryPromise = null;
      }
    });
    this.recoveryPromise = recovery;
    return recovery;
  }

  private handleAttemptFailure(error: unknown): void {
    this.emitError(error);
    if (error instanceof NacosAuthError) {
      this.close(error);
      return;
    }
    if (this.isShutdownRequested()) return;
    this.scheduleReconnect();
  }

  /**
   * Nacos can report an expired token on a typed response instead of the
   * protocol ErrorResponse. Mark it for refresh without changing the response
   * the domain layer receives; markTokenStale applies the 60s throttle.
   */
  private markAuthFailure(body: any): void {
    if (!body) return;
    if (
      body.resultCode === 401 ||
      body.resultCode === 403 ||
      body.errorCode === 401 ||
      body.errorCode === 403
    ) {
      this.auth.markTokenStale?.();
    }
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

  close(reason?: Error): void {
    if (reason && !this.shutdownError) {
      this.shutdownError = reason;
    }
    if (this._state === 'SHUTDOWN') return;
    this._state = 'SHUTDOWN';
    this.nextGeneration();
    this.connectionAbilities = {};
    this.recoveryPromise = null;
    this.stopTimers();
    const error = this.shutdownFailure();
    for (const reject of this.pendingUnary) {
      reject(error);
    }
    this.pendingUnary.clear();
    this.closeTransport();
    this.options.serverList.removeListener('reconnect', this.onServerListReconnect);
    this.options.serverList.removeListener('error', this.onServerListError);
    this.options.serverList.close();
    this.auth.close?.();
    this.emit('closed');
  }

  private async attempt(server: string | undefined, generation: number): Promise<void> {
    if (!server) {
      throw new NacosConnectionError('No server is available');
    }
    if (!this.isCurrentGeneration(generation)) {
      throw new NacosConnectionError('RPC client is shut down');
    }
    const current = this.options.serverList.getCurrent();
    const allServers = this.options.serverList.getServers();
    const loginServers = current
      ? [current, ...allServers.filter((item) => item !== current)]
      : allServers;
    const login = await this.auth.login(loginServers);
    if (!this.isCurrentGeneration(generation)) {
      throw new NacosConnectionError('RPC client is shut down');
    }
    this.currentAuthHeaders = login.headers;
    const transport = this.options.createGrpcClient(server, login.headers);
    this.transport = transport;
    transport.on('disconnected', (error?: Error) => {
      if (this.transport === transport) this.handleTransportDisconnect(error);
    });
    transport.on('connectReset', (body: ConnectResetPayload) => {
      if (this.transport === transport) this.handleConnectReset(body);
    });
    transport.on('payload', (decoded: unknown) => this.emit('payload', decoded));
    transport.on('error', (error: unknown) => this.emitError(error));
    for (const [type, handler] of this.serverPushHandlers) {
      transport.onServerPush?.(type, this.bindServerPush(transport, handler));
    }

    try {
      const result = (await transport.connect()) as
        { abilityTable?: Record<string, boolean> } | undefined;
      if (!this.isCurrentGeneration(generation)) {
        if (this.transport === transport) this.closeTransport();
        throw new NacosConnectionError('RPC client is shut down');
      }
      this.connectionAbilities = result?.abilityTable ? { ...result.abilityTable } : {};
      this.lastActivity = Date.now();
    } catch (error) {
      if (this.transport === transport) this.closeTransport();
      throw error;
    }
  }

  private enterRunning(generation: number): void {
    if (!this.isCurrentGeneration(generation)) return;
    this._state = 'RUNNING';
    this._epoch += 1;
    if (this.transport) {
      this.transportEpochs.set(this.transport, this._epoch);
    }
    this.backoff = this.baseDelay;
    this.lastActivity = Date.now();
    this.startHealthCheck();
    this.emit('connected');
  }

  private handleTransportDisconnect(error?: Error): void {
    if (this.isShutdownRequested()) return;
    this.nextGeneration();
    this.connectionAbilities = {};
    this._state = 'UNHEALTHY';
    this._epoch += 1;
    this.stopHealthCheck();
    this.closeTransport();
    this.emit('disconnected', error);
    this.scheduleReconnect();
  }

  private handleConnectReset(body: ConnectResetPayload): void {
    const target = connectResetTarget(body);
    if (target && this.options.serverList.prefer(target)) {
      this.preferredServer = this.options.serverList.getCurrent();
    }
    this.handleTransportDisconnect();
  }

  private scheduleReconnect(): void {
    if (this.isShutdownRequested() || this.reconnectTimer) return;
    const delay = Math.min(this.backoff, this.maxDelay);
    this.backoff = Math.min(this.backoff * 2, this.maxDelay);
    this.emit('reconnecting', delay);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.isShutdownRequested()) return;
      const generation = this.nextGeneration();
      const server = this.preferredServer || this.options.serverList.next();
      this.preferredServer = undefined;
      try {
        await this.attempt(server, generation);
        this.enterRunning(generation);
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
    if (
      this.isShutdownRequested() ||
      this.healthChecking ||
      this._state !== 'RUNNING' ||
      !this.transport
    ) {
      return;
    }
    this.healthChecking = true;
    const transport = this.transport;
    const generation = this.generation;
    const payload = this.codec.encode({ requestId: randomUUID() }, 'HealthCheckRequest');
    try {
      for (let attempt = 0; attempt < this.healthCheckRetries; attempt += 1) {
        if (this.isShutdownRequested()) return;
        if (this.transport !== transport || this.generation !== generation) return;
        try {
          const response = await transport.request(payload, this.healthCheckTimeout);
          if (this.transport !== transport || this.generation !== generation) return;
          const decoded = this.codec.decode(response);
          if (decoded.type === 'ErrorResponse') {
            if (decoded.body.errorCode === 301 || decoded.body.resultCode === 301) {
              void this.startRecovery(this.toServerError(decoded.body));
              return;
            }
            this.markAuthFailure(decoded.body);
            continue;
          }
          this.markAuthFailure(decoded.body);
          if (this.isSuccessResponse(decoded.body)) {
            this.lastActivity = Date.now();
            return;
          }
        } catch (_error) {
          // Try the next health-check attempt.
        }
      }
      if (this.transport === transport && this.generation === generation) {
        this.handleTransportDisconnect(new NacosTimeoutError('Nacos health check failed'));
      }
    } finally {
      this.healthChecking = false;
    }
  }

  private isSuccessResponse(body: any): boolean {
    if (!body) return false;
    if (typeof body.resultCode === 'number' && body.resultCode !== 0 && body.resultCode !== 200) {
      return false;
    }
    if (typeof body.errorCode === 'number' && body.errorCode !== 0) {
      return false;
    }
    return true;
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

  private bindServerPush(
    transport: RpcTransport,
    handler: (request: any, epoch: number) => any,
  ): (request: any) => any {
    return (request: any) => handler(request, this.transportEpochs.get(transport) ?? -1);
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
