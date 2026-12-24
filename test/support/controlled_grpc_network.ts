/**
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { EventEmitter } from 'events';
import {
  GrpcChannel,
  GrpcChannelFactory,
  GrpcClient,
  GrpcStream,
} from '../../packages/client/src/remote/grpc_client';
import { Payload, PayloadCodec } from '../../packages/client/src/remote/payload_codec';
import { NacosNamingClient } from '../../packages/client/src/naming/client';
import { NacosConfigClient } from '../../packages/client/src/config';

export interface DecodedGrpcRequest {
  type: string;
  body: any;
  headers: Record<string, string>;
  payload: Payload;
}

export function rawPayload(type: string, body: any, headers: Record<string, string> = {}): Payload {
  return {
    metadata: { type, clientIp: '127.0.0.1', headers },
    body: { value: Buffer.from(JSON.stringify(body), 'utf8'), typeUrl: '' },
  };
}

export class ControlledGrpcStream extends EventEmitter implements GrpcStream {
  written: Payload[] = [];
  ended = false;

  write(payload: Payload): void {
    this.written.push(payload);
  }

  end(): void {
    this.ended = true;
  }
}

export class ControlledGrpcChannel implements GrpcChannel {
  private readonly openedStreams: ControlledGrpcStream[] = [];
  private fallbackStream: ControlledGrpcStream | null = null;
  readonly requests: DecodedGrpcRequest[] = [];
  closed = false;

  constructor(
    readonly codec: PayloadCodec,
    readonly connectionId: string,
    private readonly responder: (
      request: DecodedGrpcRequest,
      channel: ControlledGrpcChannel,
    ) => Payload | Promise<Payload>,
  ) {}

  async request(payload: Payload, _timeoutMs: number): Promise<Payload> {
    const decoded = this.codec.decode(payload);
    const request: DecodedGrpcRequest = {
      type: decoded.type,
      body: decoded.body,
      headers: payload.metadata.headers || {},
      payload,
    };
    this.requests.push(request);
    return await this.responder(request, this);
  }

  get stream(): ControlledGrpcStream {
    if (this.openedStreams.length > 0) return this.openedStreams[this.openedStreams.length - 1];
    if (!this.fallbackStream) this.fallbackStream = new ControlledGrpcStream();
    return this.fallbackStream;
  }

  openStream(): GrpcStream {
    const stream = new ControlledGrpcStream();
    this.openedStreams.push(stream);
    return stream;
  }

  close(): void {
    this.closed = true;
  }
}

export interface ControlledGrpcConnection {
  index: number;
  channel: ControlledGrpcChannel;
  client: GrpcClient;
}

export class ControlledGrpcNetwork {
  readonly codec = new PayloadCodec();
  readonly connections: ControlledGrpcConnection[] = [];

  constructor(
    private readonly responder: (
      request: DecodedGrpcRequest,
      connection: { index: number; channel: ControlledGrpcChannel; client: GrpcClient },
    ) => Payload | Promise<Payload>,
  ) {}

  createClient = (
    common: any,
    server: string,
    module: 'config' | 'naming',
    logger: any,
    authHeaders?: () => Record<string, string>,
  ): GrpcClient => {
    const index = this.connections.length;
    const connection = { index } as ControlledGrpcConnection;
    const channel = new ControlledGrpcChannel(
      this.codec,
      `conn-${index + 1}`,
      (request, current) => {
        connection.channel = current;
        if (request.type === 'ServerCheckRequest') {
          return rawPayload('ServerCheckResponse', {
            resultCode: 200,
            errorCode: 0,
            message: 'ok',
            requestId: request.body.requestId,
            connectionId: `conn-${index + 1}`,
            supportAbilityNegotiation: false,
          });
        }
        return this.responder(request, connection);
      },
    );
    const factory: GrpcChannelFactory = { create: () => channel };
    const client = new GrpcClient({
      common,
      server,
      module,
      logger,
      factory,
      codec: this.codec,
      authHeaders,
      serverCheckTimeout: 200,
      setupAckTimeout: 200,
    });
    connection.channel = channel;
    connection.client = client;
    this.connections.push(connection);
    return client;
  };

  connectionFor(channel: ControlledGrpcChannel): ControlledGrpcConnection {
    return this.connections.find((connection) => connection.channel === channel)!;
  }

  emitPush(connection: ControlledGrpcConnection, body: any): void {
    connection.channel.stream.emit('data', rawPayload('NotifySubscriberRequest', body));
  }

  emitPushOnStream(stream: ControlledGrpcStream, body: any): void {
    stream.emit('data', rawPayload('NotifySubscriberRequest', body));
  }

  decodedWrites(stream: ControlledGrpcStream): Array<{ type: string; body: any }> {
    return stream.written.map((payload) => this.codec.decode(payload));
  }
}

export interface PublicNamingHarness {
  client: NacosNamingClient;
  connection: any;
  network: ControlledGrpcNetwork;
}

export async function createPublicNamingClient(
  network: ControlledGrpcNetwork,
  logger: any,
  options: Record<string, any> = {},
): Promise<PublicNamingHarness> {
  const client = new NacosNamingClient({
    logger,
    serverList: '127.0.0.1:8848',
    requestTimeout: 150,
    ...options,
  });
  client.on('error', () => {
    // Background errors are asserted by the tests that care about them.
  });
  const connection = (client as any)._connection;
  connection.options.createGrpcClient = (server: string) =>
    network.createClient(connection.options.common, server, 'naming', logger, () =>
      connection.getAuthHeaders(),
    );
  // Make reconnect backoff fast in tests without changing production defaults.
  connection.baseDelay = 10;
  connection.maxDelay = 20;
  connection.healthCheckIdle = 100000;
  await client.ready();
  return { client, connection, network };
}

export interface PublicConfigHarness {
  client: NacosConfigClient;
  runtime: any;
  connection: any;
  network: ControlledGrpcNetwork;
}

export async function createPublicConfigClient(
  network: ControlledGrpcNetwork,
  logger: any,
  options: Record<string, any> = {},
): Promise<PublicConfigHarness> {
  const client = new NacosConfigClient({
    logger,
    serverList: '127.0.0.1:8848',
    requestTimeout: 150,
    ...options,
  });
  client.on('error', () => {
    // Background errors are asserted by the tests that care about them.
  });
  const runtime = (client as any)._client;
  const connection = runtime._grpcConnection;
  connection.options.createGrpcClient = (server: string) =>
    network.createClient(connection.options.common, server, 'config', logger, () =>
      connection.getAuthHeaders(),
    );
  // Make reconnect backoff fast in tests without changing production defaults.
  connection.baseDelay = 10;
  connection.maxDelay = 20;
  connection.healthCheckIdle = 100000;
  await client.ready();
  return { client, runtime, connection, network };
}
