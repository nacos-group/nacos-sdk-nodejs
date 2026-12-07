import * as crypto from 'crypto';
import { NacosConnectionError, NacosServerError } from '../common/errors';
import { Payload, PayloadCodec } from './payload_codec';
import { RpcClient } from './rpc_client';

function createRequestId(): string {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

/** The domain-facing transport contract used by the naming and config proxies. */
export interface NamingTransportClient {
  request<Res = any>(message: any, requestType: string, timeoutMs?: number): Promise<Res>;
  streamRequest<Res = any>(message: any, requestType: string, timeoutMs?: number): Promise<Res>;
  registerServerPushHandler(type: string, handler: (request: any) => any): void;
  removeServerPushHandler(type: string): void;
  getServerPushHandler?(type: string): ((request: any) => any) | undefined;
  isConnected(): boolean;
  onReconnect(callback: () => void): void;
}

/**
 * Adapts the retrying RpcClient to the request and push API the proxies use.
 */
export class RpcTransportClient implements NamingTransportClient {
  private readonly rpc: RpcClient;
  private readonly codec = new PayloadCodec();
  private readonly handlers = new Map<string, (request: any) => any>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly authHeaders: () => Record<string, string>;

  constructor(rpc: RpcClient, authHeaders?: () => Record<string, string>) {
    this.rpc = rpc;
    this.authHeaders = authHeaders || (() => this.rpc.getAuthHeaders());
    this.rpc.on('payload', (decoded: { type: string; body: any }) => {
      this.handlePayload(decoded);
    });
    this.rpc.on('closed', () => {
      this.rejectPending(new NacosConnectionError('RPC client is shut down'));
    });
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
    const requestId = createRequestId();
    const payload = this.codec.encode({ ...message, requestId }, requestType, this.authHeaders());
    const responsePayload = await this.rpc.request(payload, timeoutMs);
    const decoded = this.codec.decode(responsePayload);
    if (decoded.type === 'ErrorResponse') {
      throw new NacosServerError(
        `ErrorResponse: errorCode=${decoded.body.errorCode}, resultCode=${decoded.body.resultCode}, message=${decoded.body.message || ''}`,
        { resultCode: decoded.body.resultCode, errorCode: decoded.body.errorCode },
      );
    }
    return decoded.body as Res;
  }

  async streamRequest<Res = any>(
    message: any,
    requestType: string,
    timeoutMs: number = this.rpc.requestTimeout,
  ): Promise<Res> {
    const requestId = createRequestId();
    const payload = this.codec.encode({ ...message, requestId }, requestType, this.authHeaders());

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

  registerServerPushHandler(type: string, handler: (request: any) => any): void {
    this.handlers.set(type, handler);
    this.rpc.onServerPush(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.handlers.delete(type);
    this.rpc.removeServerPushHandler(type);
  }

  getServerPushHandler(type: string): ((request: any) => any) | undefined {
    return this.handlers.get(type);
  }

  isConnected(): boolean {
    return this.rpc.state === 'RUNNING';
  }

  onReconnect(callback: () => void): void {
    this.rpc.on('connected', callback);
  }

  private handlePayload(decoded: { type: string; body: any }): void {
    const requestId: string | undefined = decoded.body && decoded.body.requestId;
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    if (decoded.type === 'ErrorResponse') {
      pending.reject(
        new NacosServerError(
          `ErrorResponse: errorCode=${decoded.body.errorCode}, resultCode=${decoded.body.resultCode}, message=${decoded.body.message || ''}`,
          { resultCode: decoded.body.resultCode, errorCode: decoded.body.errorCode },
        ),
      );
    } else {
      pending.resolve(decoded.body);
    }
  }
}
