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

declare function require(module: string): any;
const dgram = require('dgram');
const Base = require('sdk-base');
const assert = require('assert');

import { tryDecompress } from './utils';

export class PushReceiver extends Base {
  private _udpPort: number;
  private _inited: boolean;
  private _isClosed: boolean;
  private _hostReactor: any;
  private _server: any;
  private _closingServer: any;
  private _serverClosePromise: Promise<void> | null;

  constructor(hostReactor: any) {
    assert(hostReactor, '[PushReceiver] hostReactor is required');
    super({});

    this._udpPort = 0;
    this._inited = false;
    this._isClosed = false;
    this._hostReactor = hostReactor;
    this._closingServer = null;
    this._serverClosePromise = null;
    this._createServer();
  }

  get logger(): any {
    return this._hostReactor.logger;
  }

  get udpPort(): number {
    return this._udpPort;
  }

  _createServer(): void {
    const server = dgram.createSocket({
      type: 'udp4',
    });
    this._server = server;
    this._closingServer = null;
    this._serverClosePromise = null;
    server.once('error', (err: any) => {
      this._closeServer(server);
      err.name = 'PushReceiverError';
      this.emit('error', err);
    });
    server.once('close', () => {
      if (!this._isClosed && this._server === server) {
        this._createServer();
      }
    });
    server.once('listening', () => {
      const address = server.address();
      this._udpPort = address.port;
      if (!this._inited) {
        this.ready(true);
      }
      this.logger.info('[PushReceiver] udp server listen on %s:%s', address.address, address.port);
    });
    server.on('message', (msg: any, rinfo: any) => this._handlePushMessage(msg, rinfo));
    // randomly bind a port
    server.bind({ port: 0, exclusive: true }, null);
  }

  private _closeServer(server: any): Promise<void> {
    if (this._closingServer === server && this._serverClosePromise) {
      return this._serverClosePromise;
    }
    this._closingServer = server;
    this._serverClosePromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.once('close', done);
      try {
        server.close(done);
      } catch (_error) {
        // A dgram socket that is already closing throws here; the close event still settles it.
        done();
      }
    });
    return this._serverClosePromise;
  }

  _handlePushMessage(msg: any, rinfo: any): void {
    if (this._isClosed) return;
    try {
      const jsonStr = tryDecompress(msg).toString();
      const pushPacket = JSON.parse(jsonStr);
      this.logger.info(
        '[PushReceiver] received push data: %s from %s:%s',
        jsonStr,
        rinfo.address,
        rinfo.port,
      );
      let ack: string;
      if (pushPacket.type === 'dom') {
        this._hostReactor.processServiceJSON(pushPacket.data);
        ack = JSON.stringify({
          type: 'push-ack',
          lastRefTime: pushPacket.lastRefTime,
          data: '',
        });
      } else if (pushPacket.type === 'dump') {
        ack = JSON.stringify({
          type: 'dump-ack',
          lastRefTime: pushPacket.lastRefTime,
          data: JSON.stringify(this._hostReactor.getServiceInfoMap()),
        });
      } else {
        ack = JSON.stringify({
          type: 'unknown-ack',
          lastRefTime: pushPacket.lastRefTime,
          data: '',
        });
      }
      this._server.send(ack, rinfo.port, rinfo.address);
    } catch (err) {
      (err as any).name = 'PushReceiverError';
      (err as any).message += ' error while receiving push data';
      this.emit('error', err);
    }
  }

  close(): Promise<void> {
    this._isClosed = true;
    const server = this._server;
    this._server = null;
    if (server) {
      return this._closeServer(server);
    }
    return this._serverClosePromise || Promise.resolve();
  }
}
