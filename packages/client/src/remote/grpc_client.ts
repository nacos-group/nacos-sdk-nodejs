import { EventEmitter } from 'events';
import * as path from 'path';
import * as crypto from 'crypto';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosError,
  NacosServerError,
  NacosTimeoutError,
} from '../common/errors';
import { NacosLogger, NormalizedCommonOptions } from '../common/options';
import { Payload, PayloadCodec } from './payload_codec';

const PROTO_PATH = path.join(__dirname, '../../proto/nacos_grpc_service.proto');
const PACKAGE_VERSION: string = require('../../package.json').version;
const DEFAULT_SERVER_CHECK_TIMEOUT = 3000;
const DEFAULT_SETUP_ACK_TIMEOUT = 5000;
// grpc-js pools subchannels globally by default, so every client in one process
// would share one TCP connection and one server-side connectionId. Nacos binds
// a connection to that id, so each client needs its own subchannel pool.
const CHANNEL_OPTIONS = { 'grpc.use_local_subchannel_pool': 1 };

function createRequestId(): string {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function loadProto(): any {
  return grpc.loadPackageDefinition(
    protoLoader.loadSync(PROTO_PATH, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    }),
  );
}

function toBuffer(value: string | Buffer | undefined): Buffer | undefined {
  if (value === undefined) return undefined;
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function createCredentials(common: NormalizedCommonOptions): grpc.ChannelCredentials {
  if (common.tls) {
    return grpc.credentials.createSsl(
      toBuffer(common.tls.ca) ?? null,
      toBuffer(common.tls.key),
      toBuffer(common.tls.cert),
    );
  }
  if (common.ssl) {
    return grpc.credentials.createSsl();
  }
  return grpc.credentials.createInsecure();
}

export interface GrpcStream extends EventEmitter {
  write(payload: Payload): void;
  end(): void;
}

export interface GrpcChannel {
  request(payload: Payload, timeoutMs: number): Promise<Payload>;
  openStream(): GrpcStream;
  close(): void;
}

export interface GrpcChannelFactory {
  create(target: string, credentials: grpc.ChannelCredentials): GrpcChannel;
}

export interface GrpcClientOptions {
  common: NormalizedCommonOptions;
  server: string;
  module: 'config' | 'naming';
  logger: NacosLogger;
  factory?: GrpcChannelFactory;
  codec?: PayloadCodec;
  labels?: Record<string, string>;
  authHeaders?: () => Record<string, string>;
  serverCheckTimeout?: number;
  setupAckTimeout?: number;
  clientVersion?: string;
}

export interface GrpcHandshakeResult {
  connectionId: string;
  supportAbilityNegotiation: boolean;
  abilityTable: Record<string, boolean>;
}

let cachedDefinition: any = null;

export const defaultFactory: GrpcChannelFactory = {
  create(target, credentials) {
    if (!cachedDefinition) {
      cachedDefinition = loadProto();
    }
    const RequestService = cachedDefinition.Request;
    const BiRequestStreamService = cachedDefinition.BiRequestStream;
    const requestService = new RequestService(target, credentials, CHANNEL_OPTIONS);
    const biStreamService = new BiRequestStreamService(target, credentials, {
      ...CHANNEL_OPTIONS,
      channelOverride: requestService.getChannel(),
    } as any);

    return {
      request(payload, timeoutMs) {
        return new Promise<Payload>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new NacosTimeoutError(`gRPC unary request timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
          requestService.request(payload, (err: unknown, response: Payload) => {
            clearTimeout(timer);
            if (err) {
              reject(err);
            } else {
              resolve(response);
            }
          });
        });
      },
      openStream() {
        return biStreamService.requestBiStream();
      },
      close() {
        requestService.close();
        biStreamService.close();
      },
    };
  },
};

/**
 * Low-level gRPC client: channel, stream, ServerCheck and the setup handshake.
 * Connection state, reconnects, health checks and retries belong to RpcClient.
 */
export class GrpcClient extends EventEmitter {
  private readonly options: GrpcClientOptions;
  private readonly codec: PayloadCodec;
  private readonly factory: GrpcChannelFactory;
  private channel: GrpcChannel | null = null;
  private stream: GrpcStream | null = null;
  private readonly writableStreams = new WeakSet<GrpcStream>();
  private closed = false;
  private pushHandlers: Map<string, (request: any) => any> = new Map();
  private setupAckWaiter: {
    resolve: (table: Record<string, boolean>) => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(options: GrpcClientOptions) {
    super();
    this.options = options;
    this.codec = options.codec || new PayloadCodec();
    this.factory = options.factory || defaultFactory;
  }

  async connect(): Promise<GrpcHandshakeResult> {
    try {
      return await this.handshake();
    } catch (error) {
      const mapped =
        error instanceof NacosError
          ? error
          : new NacosConnectionError(
              `gRPC connection failed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
      this.close();
      throw mapped;
    }
  }

  private async handshake(): Promise<GrpcHandshakeResult> {
    this.channel = this.factory.create(this.options.server, createCredentials(this.options.common));

    const serverCheckPayload = this.encode({ requestId: createRequestId() }, 'ServerCheckRequest');
    const serverCheckResponse = await this.channel.request(
      serverCheckPayload,
      this.options.serverCheckTimeout ?? DEFAULT_SERVER_CHECK_TIMEOUT,
    );
    const decoded = this.codec.decode(serverCheckResponse);
    if (decoded.type === 'ErrorResponse') {
      const body = decoded.body;
      const message = `ServerCheck failed: errorCode=${body.errorCode}, resultCode=${body.resultCode}, message=${body.message || ''}`;
      const options = { resultCode: body.resultCode, errorCode: body.errorCode };
      if (
        body.resultCode === 401 ||
        body.resultCode === 403 ||
        body.errorCode === 401 ||
        body.errorCode === 403
      ) {
        throw new NacosAuthError(message, options);
      }
      throw new NacosServerError(message, options);
    }
    const body = decoded.body;

    const stream = this.channel.openStream();
    this.stream = stream;
    this.writableStreams.add(stream);
    stream.on('data', (payload: Payload) => this.handleIncoming(payload, stream));
    stream.on('error', (error: Error) => {
      this.writableStreams.delete(stream);
      if (this.stream === stream) {
        this.failSetupAck(
          new NacosConnectionError('gRPC stream failed during setup', { cause: error }),
        );
        this.emit('disconnected', error);
      }
    });
    stream.on('end', () => {
      this.writableStreams.delete(stream);
      if (this.stream === stream) {
        this.failSetupAck(new NacosConnectionError('gRPC stream ended during setup'));
        this.emit('disconnected');
      }
    });

    stream.write(
      this.encode(
        {
          requestId: createRequestId(),
          clientVersion: this.options.clientVersion || `Nacos-Node-Client:v${PACKAGE_VERSION}`,
          tenant: this.options.common.namespace,
          labels: { source: 'sdk', module: this.options.module, ...(this.options.labels || {}) },
          abilityTable: {},
        },
        'ConnectionSetupRequest',
      ),
    );

    let abilityTable: Record<string, boolean> = {};
    if (body.supportAbilityNegotiation) {
      abilityTable = await this.waitForSetupAck(
        this.options.setupAckTimeout ?? DEFAULT_SETUP_ACK_TIMEOUT,
      );
    }

    return {
      connectionId: body.connectionId || '',
      supportAbilityNegotiation: !!body.supportAbilityNegotiation,
      abilityTable,
    };
  }

  async request(payload: Payload, timeoutMs: number): Promise<Payload> {
    if (!this.channel) {
      throw new NacosConnectionError('gRPC client is not connected');
    }
    return this.channel.request(this.withAuthHeaders(payload), timeoutMs);
  }

  streamWrite(payload: Payload): void {
    if (!this.stream) {
      throw new NacosConnectionError('gRPC client is not connected');
    }
    this.stream.write(this.withAuthHeaders(payload));
  }

  /**
   * Applies the current connection's login headers at send time, so a payload
   * encoded before a reconnect (or a health check encoded without headers) still
   * carries the token of the connection that actually sends it.
   */
  private withAuthHeaders(payload: Payload): Payload {
    const headers = this.options.authHeaders ? this.options.authHeaders() : undefined;
    if (!headers || Object.keys(headers).length === 0) {
      return payload;
    }
    return {
      ...payload,
      metadata: {
        ...payload.metadata,
        headers: { ...payload.metadata.headers, ...headers },
      },
    };
  }

  onServerPush(type: string, handler: (request: any) => any): void {
    this.pushHandlers.set(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.pushHandlers.delete(type);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failSetupAck(new NacosConnectionError('gRPC client closed during setup'));
    if (this.stream) {
      this.writableStreams.delete(this.stream);
      try {
        this.stream.end();
      } catch (_error) {
        // Ignore a stream that already closed.
      }
      this.stream = null;
    }
    if (this.channel) {
      try {
        this.channel.close();
      } catch (_error) {
        // Ignore a channel that already closed.
      }
      this.channel = null;
    }
    this.emit('closed');
  }

  private encode(message: any, type: string): Payload {
    const headers = this.options.authHeaders ? this.options.authHeaders() : undefined;
    return this.codec.encode(message, type, headers);
  }

  private handleIncoming(payload: Payload, origin: GrpcStream): void {
    let decoded: { type: string; body: any };
    try {
      decoded = this.codec.decode(payload);
    } catch (error) {
      this.emit('error', error);
      return;
    }

    const { type, body } = decoded;
    if (type === 'SetupAckRequest') {
      this.writeResponse(body.requestId, 'SetupAckResponse', origin);
      const waiter = this.setupAckWaiter;
      this.setupAckWaiter = null;
      waiter?.resolve(body.abilityTable || {});
      return;
    }
    if (type === 'ConnectResetRequest') {
      this.writeResponse(body.requestId, 'ConnectResetResponse', origin);
      this.emit('connectReset', body);
      return;
    }
    if (type === 'ClientDetectionRequest') {
      this.writeResponse(body.requestId, 'ClientDetectionResponse', origin);
      return;
    }

    const handler = this.pushHandlers.get(type);
    if (handler) {
      Promise.resolve()
        .then(() => handler(body))
        .then((response) => {
          if (response && body.requestId) {
            this.writeToStream(
              origin,
              this.codec.encode(response, response.__type || `${type}Response`),
            );
          }
        })
        .catch((error) => this.emit('error', error));
      return;
    }
    this.emit('payload', decoded);
  }

  private writeResponse(requestId: string, type: string, origin: GrpcStream): void {
    this.writeToStream(origin, this.codec.encode({ requestId }, type));
  }

  /** Replies travel only on the originating stream while it is still writable. */
  private writeToStream(stream: GrpcStream, payload: Payload): void {
    if (this.closed || !this.writableStreams.has(stream)) return;
    try {
      stream.write(payload);
    } catch (error) {
      this.emit('error', error);
    }
  }

  private waitForSetupAck(timeoutMs: number): Promise<Record<string, boolean>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.setupAckWaiter = null;
        reject(new NacosConnectionError(`SetupAckRequest not received within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.setupAckWaiter = {
        resolve: (table) => {
          clearTimeout(timer);
          this.setupAckWaiter = null;
          resolve(table);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.setupAckWaiter = null;
          reject(error);
        },
      };
    });
  }

  private failSetupAck(error: Error): void {
    const waiter = this.setupAckWaiter;
    if (!waiter) return;
    this.setupAckWaiter = null;
    waiter.reject(error);
  }
}
