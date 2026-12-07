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

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { GrpcClient } from '../../../packages/client/src/remote/grpc_client';
import { PayloadCodec } from '../../../packages/client/src/remote/payload_codec';
import { NacosConnectionError } from '../../../packages/client/src/common/errors';
import { TlsOptions, normalizeCommonOptions } from '../../../packages/client/src/common/options';

const TLS_DIR = path.join(__dirname, '../../support/tls');
const PROTO_PATH = path.join(__dirname, '../../../packages/client/proto/nacos_grpc_service.proto');

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function readPem(name: string): Buffer {
  return fs.readFileSync(path.join(TLS_DIR, name));
}

let cachedDefinition: any = null;

function loadDefinition(): any {
  if (!cachedDefinition) {
    cachedDefinition = grpc.loadPackageDefinition(
      protoLoader.loadSync(PROTO_PATH, {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: true,
        oneofs: true,
      }),
    );
  }
  return cachedDefinition;
}

interface TlsTestServer {
  server: grpc.Server;
  port: number;
}

async function startTlsServer(options: {
  cert: Buffer;
  key: Buffer;
  requireClientCertificate?: boolean;
}): Promise<TlsTestServer> {
  const server = new grpc.Server();
  const definition = loadDefinition();
  const codec = new PayloadCodec();

  server.addService(definition.Request.service, {
    request(call: grpc.ServerUnaryCall<any, any>, callback: grpc.sendUnaryData<any>) {
      const decoded = codec.decode(call.request);
      if (decoded.type === 'ServerCheckRequest') {
        callback(
          null,
          codec.encode(
            {
              resultCode: 200,
              errorCode: 0,
              connectionId: 'tls-connection',
              supportAbilityNegotiation: false,
            },
            'ServerCheckResponse',
          ),
        );
        return;
      }
      callback(null, codec.encode({ resultCode: 200 }, 'ServerCheckResponse'));
    },
  });
  server.addService(definition.BiRequestStream.service, {
    requestBiStream(call: grpc.ServerDuplexStream<any, any>) {
      call.on('data', () => {
        /* the handshake only needs an open stream */
      });
      call.on('end', () => call.end());
    },
  });

  const credentials = grpc.ServerCredentials.createSsl(
    options.requireClientCertificate ? readPem('ca.pem') : null,
    [{ private_key: options.key, cert_chain: options.cert }],
    !!options.requireClientCertificate,
  );
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', credentials, (error, boundPort) => {
      if (error) {
        reject(error);
      } else {
        resolve(boundPort);
      }
    });
  });
  return { server, port };
}

function createClient(port: number, tls: TlsOptions): GrpcClient {
  return new GrpcClient({
    common: normalizeCommonOptions({ serverAddr: '127.0.0.1:8848', tls }),
    server: `127.0.0.1:${port}`,
    module: 'config',
    logger,
    serverCheckTimeout: 3000,
  });
}

describe('test/integration/grpc/tls.test.ts', () => {
  let running: grpc.Server | null = null;

  afterEach(() => {
    if (running) {
      running.forceShutdown();
      running = null;
    }
  });

  it('CON-18: connects to a server whose CA is trusted', async () => {
    const started = await startTlsServer({
      cert: readPem('server.pem'),
      key: readPem('server.key'),
    });
    running = started.server;
    const client = createClient(started.port, { ca: readPem('ca.pem') });
    try {
      const result = await client.connect();
      assert.strictEqual(result.connectionId, 'tls-connection');
    } finally {
      client.close();
    }
  });

  it('CON-18: rejects an untrusted CA', async () => {
    const started = await startTlsServer({
      cert: readPem('server.pem'),
      key: readPem('server.key'),
    });
    running = started.server;
    const client = createClient(started.port, { ca: readPem('wrong-ca.pem') });
    try {
      await assert.rejects(
        () => client.connect(),
        (error: unknown) => error instanceof NacosConnectionError && !!error.cause,
      );
    } finally {
      client.close();
    }
  });

  it('CON-18: rejects a hostname mismatch', async () => {
    const started = await startTlsServer({
      cert: readPem('server-wrong-host.pem'),
      key: readPem('server-wrong-host.key'),
    });
    running = started.server;
    const client = createClient(started.port, { ca: readPem('ca.pem') });
    try {
      await assert.rejects(() => client.connect(), NacosConnectionError);
    } finally {
      client.close();
    }
  });

  it('CON-18: connects with a valid client certificate', async () => {
    const started = await startTlsServer({
      cert: readPem('server.pem'),
      key: readPem('server.key'),
      requireClientCertificate: true,
    });
    running = started.server;
    const client = createClient(started.port, {
      ca: readPem('ca.pem'),
      cert: readPem('client.pem'),
      key: readPem('client.key'),
    });
    try {
      const result = await client.connect();
      assert.strictEqual(result.connectionId, 'tls-connection');
    } finally {
      client.close();
    }
  });

  it('CON-18: rejects a missing client certificate', async () => {
    const started = await startTlsServer({
      cert: readPem('server.pem'),
      key: readPem('server.key'),
      requireClientCertificate: true,
    });
    running = started.server;
    const client = createClient(started.port, { ca: readPem('ca.pem') });
    try {
      await assert.rejects(() => client.connect(), NacosConnectionError);
    } finally {
      client.close();
    }
  });

  it('CON-18: rejects a client certificate from another CA', async () => {
    const started = await startTlsServer({
      cert: readPem('server.pem'),
      key: readPem('server.key'),
      requireClientCertificate: true,
    });
    running = started.server;
    const client = createClient(started.port, {
      ca: readPem('ca.pem'),
      cert: readPem('wrong-client.pem'),
      key: readPem('wrong-client.key'),
    });
    try {
      await assert.rejects(() => client.connect(), NacosConnectionError);
    } finally {
      client.close();
    }
  });
});
