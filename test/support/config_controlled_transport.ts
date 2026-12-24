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
import type {
  NamingConnectionEvent,
  NamingPushHandler,
  NamingTransportClient,
} from '../../packages/client/src/remote/rpc_transport_client';

export interface ControlledRequest {
  type: string;
  message: any;
}

interface PendingRequest extends ControlledRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  settled: boolean;
  epoch: number;
}

/**
 * In-process transport for config pipeline tests. Requests stay pending until
 * the test responds unless `autoRespond` is set.
 */
export class ControlledConfigTransport implements NamingTransportClient {
  epoch = 0;
  connected = true;
  abilities: Record<string, boolean> = {};
  requests: PendingRequest[] = [];
  /** Calls answered immediately by `autoRespond`, recorded so tests can count them. */
  autoRequests: ControlledRequest[] = [];
  pushHandlers = new Map<string, NamingPushHandler>();
  /** When set, requests resolve immediately and are recorded only in `autoRequests`. */
  autoRespond: ((message: any, type: string) => any) | null = null;
  private readonly events = new EventEmitter();

  request<Res = any>(message: any, requestType: string): Promise<Res> {
    return this.enqueue<Res>(message, requestType);
  }

  requestWithEpoch<Res = any>(
    message: any,
    requestType: string,
  ): Promise<{ body: Res; epoch: number }> {
    const epoch = this.epoch;
    return this.enqueue<Res>(message, requestType).then((body) => ({ body, epoch }));
  }

  private enqueue<Res = any>(message: any, type: string): Promise<Res> {
    if (this.autoRespond) {
      this.autoRequests.push({ type, message });
      return Promise.resolve(this.autoRespond(message, type) as Res);
    }
    return new Promise<Res>((resolve, reject) => {
      this.requests.push({ type, message, resolve, reject, settled: false, epoch: this.epoch });
    });
  }

  streamRequest<Res = any>(message: any, requestType: string): Promise<Res> {
    return this.request<Res>(message, requestType);
  }

  respond(index: number, body: any): void {
    const pending = this.requests[index];
    if (!pending || pending.settled) {
      throw new Error(`request ${index} is not pending`);
    }
    pending.settled = true;
    pending.resolve(body);
  }

  fail(index: number, error: Error): void {
    const pending = this.requests[index];
    if (!pending || pending.settled) {
      throw new Error(`request ${index} is not pending`);
    }
    pending.settled = true;
    pending.reject(error);
  }

  /** Resolves the last pending request; returns false when none is pending. */
  respondLast(body: any): boolean {
    const index = this.lastPendingIndex();
    if (index < 0) return false;
    this.respond(index, body);
    return true;
  }

  lastPendingIndex(): number {
    for (let index = this.requests.length - 1; index >= 0; index -= 1) {
      if (!this.requests[index].settled) return index;
    }
    return -1;
  }

  lastRequest(type?: string): ControlledRequest | undefined {
    for (let index = this.requests.length - 1; index >= 0; index -= 1) {
      if (!type || this.requests[index].type === type) return this.requests[index];
    }
    return undefined;
  }

  disconnect(): void {
    this.connected = false;
    this.epoch += 1;
    this.events.emit('change', {
      type: 'disconnected',
      epoch: this.epoch,
    } as NamingConnectionEvent);
  }

  connect(): void {
    this.connected = true;
    this.epoch += 1;
    this.events.emit('change', { type: 'connected', epoch: this.epoch } as NamingConnectionEvent);
  }

  setAbility(name: string, value: boolean): void {
    this.abilities[name] = value;
  }

  push(request: any, epoch: number = this.epoch): any {
    const handler = this.pushHandlers.get('ConfigChangeNotifyRequest');
    if (!handler) throw new Error('no push handler registered');
    return handler(request, epoch);
  }

  registerServerPushHandler(type: string, handler: NamingPushHandler): void {
    this.pushHandlers.set(type, handler);
  }

  removeServerPushHandler(type: string): void {
    this.pushHandlers.delete(type);
  }

  getServerPushHandler(type: string): NamingPushHandler | undefined {
    return this.pushHandlers.get(type);
  }

  supports(ability: string): boolean {
    return this.abilities[ability] === true;
  }

  isConnected(): boolean {
    return this.connected;
  }

  onReconnect(callback: () => void): void {
    // The production client derives reconnect from the connection-change stream,
    // so mirror that instead of listening for an event this helper never emits.
    this.onConnectionChange((event) => {
      if (event.type === 'connected') callback();
    });
  }

  onConnectionChange(callback: (event: NamingConnectionEvent) => void): () => void {
    this.events.on('change', callback);
    return () => {
      this.events.removeListener('change', callback);
    };
  }

  close(): void {
    this.events.removeAllListeners();
  }
}
