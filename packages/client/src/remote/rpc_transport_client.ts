import * as crypto from 'crypto';
import { NacosAuthError, NacosConnectionError, NacosServerError } from '../common/errors';
import { Payload, PayloadCodec } from './payload_codec';
import { RpcClient } from './rpc_client';

function createRequestId(): string {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function toErrorResponse(body: any): NacosServerError {
  const message = `ErrorResponse: errorCode=${body.errorCode}, resultCode=${body.resultCode}, message=${body.message || ''}`;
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

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

/** A connection change observed by naming lifecycle state. */
export type NamingConnectionEvent =
  { type: 'connected'; epoch: number } | { type: 'disconnected'; epoch: number };

/** The domain-facing transport contract used by the naming and config proxies. */
export type NamingPushHandler = (request: any, epoch?: number) => any;

export interface NamingTransportClient {
  request<Res = any>(message: any, requestType: string, timeoutMs?: number): Promise<Res>;
  /** Returns the response together with the connection epoch that served it. */
  requestWithEpoch?<Res = any>(
    message: any,
    requestType: string,
    timeoutMs?: number,
  ): Promise<{ body: Res; epoch: number }>;
  streamRequest<Res = any>(message: any, requestType: string, timeoutMs?: number): Promise<Res>;
  registerServerPushHandler(type: string, handler: NamingPushHandler): void;
  removeServerPushHandler(type: string): void;
  getServerPushHandler?(type: string): NamingPushHandler | undefined;
  readonly epoch: number;
  supports(ability: string): boolean;
  isConnected(): boolean;
  onReconnect(callback: () => void): void;
  onConnectionChange(callback: (event: NamingConnectionEvent) => void): () => void;
}

/**
 * Adapts the retrying RpcClient to the request and push API the proxies use.
 */
export class RpcTransportClient implements NamingTransportClient {
  private readonly rpc: RpcClient;
  private readonly codec = new PayloadCodec();
  private readonly handlers = new Map<string, NamingPushHandler>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly authHeaders:
    ((requestType: string, body: any) => Record<string, string>) | undefined;

  constructor(
    rpc: RpcClient,
    authHeaders?: (requestType: string, body: any) => Record<string, string>,
  ) {
    this.rpc = rpc;
    this.authHeaders = authHeaders;
    this.rpc.on('payload', (decoded: { type: string; body: any }) => {
      this.handlePayload(decoded);
    });
    this.rpc.on('closed', () => {
      this.rejectPending(
        this.rpc.getShutdownError() ?? new NacosConnectionError('RPC client is shut down'),
      );
    });
  }

  private headersFor(requestType: string, body: any): Record<string, string> {
    if (this.authHeaders) {
      return this.authHeaders(requestType, body);
    }
    return this.rpc.getAuthHeaders(requestType, body);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async request<Res = any>(
    message: any,
    requestType: string,
    timeoutMs: number = this.rpc.requestTimeout,
  ): Promise<Res> {
    const { body } = await this.requestWithEpoch<Res>(message, requestType, timeoutMs);
    return body;
  }

  async requestWithEpoch<Res = any>(
    message: any,
    requestType: string,
    timeoutMs: number = this.rpc.requestTimeout,
  ): Promise<{ body: Res; epoch: number }> {
    const requestId = createRequestId();
    const payload = this.codec.encode(
      { ...message, requestId },
      requestType,
      this.headersFor(requestType, message),
    );
    const { response: responsePayload, epoch } = await this.rpc.requestWithEpoch(
      payload,
      timeoutMs,
    );
    const decoded = this.codec.decode(responsePayload);
    if (decoded.type === 'ErrorResponse') {
      throw toErrorResponse(decoded.body);
    }
    return { body: decoded.body as Res, epoch };
  }

  async streamRequest<Res = any>(
    message: any,
    requestType: string,
    timeoutMs: number = this.rpc.requestTimeout,
  ): Promise<Res> {
    const requestId = createRequestId();
    const payload = this.codec.encode(
      { ...message, requestId },
      requestType,
      this.headersFor(requestType, message),
    );

    return new Promise<Res>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`streamRequest timed out after ${timeoutMs}ms for ${requestType}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, timer });

      try {
        this.rpc.streamWrite(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  registerServerPushHandler(type: string, handler: NamingPushHandler): void {
    this.handlers.set(type, handler);
    this.rpc.onServerPush(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.handlers.delete(type);
    this.rpc.removeServerPushHandler(type);
  }

  getServerPushHandler(type: string): NamingPushHandler | undefined {
    return this.handlers.get(type);
  }

  isConnected(): boolean {
    return this.rpc.state === 'RUNNING';
  }

  get epoch(): number {
    return this.rpc.epoch;
  }

  supports(ability: string): boolean {
    return this.rpc.supports(ability);
  }

  onReconnect(callback: () => void): void {
    this.rpc.on('connected', callback);
  }

  onConnectionChange(callback: (event: NamingConnectionEvent) => void): () => void {
    const onConnected = () => callback({ type: 'connected', epoch: this.rpc.epoch });
    const onDisconnected = () => callback({ type: 'disconnected', epoch: this.rpc.epoch });
    this.rpc.on('connected', onConnected);
    this.rpc.on('disconnected', onDisconnected);
    return () => {
      this.rpc.removeListener('connected', onConnected);
      this.rpc.removeListener('disconnected', onDisconnected);
    };
  }

  private handlePayload(decoded: { type: string; body: any }): void {
    const requestId: string | undefined = decoded.body && decoded.body.requestId;
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    if (decoded.type === 'ErrorResponse') {
      pending.reject(toErrorResponse(decoded.body));
    } else {
      pending.resolve(decoded.body);
    }
  }
}
