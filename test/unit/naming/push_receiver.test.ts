/*
 * Copyright 1999-2026 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'node:assert/strict';
import { PushReceiver } from '../../../packages/client/src/naming/push_receiver';

const logger = { info() {}, debug() {}, warn() {}, error() {} };

function makeHostReactor(overrides: Record<string, unknown> = {}) {
  return {
    logger,
    processServiceJSON() {},
    getServiceInfoMap() {
      return {};
    },
    ...overrides,
  };
}

function waitFor<T>(promise: Promise<T>, timeout = 1000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeout}ms`)), timeout);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe('test/unit/naming/push_receiver.test.ts', () => {
  it('LC-07: close is idempotent and waits for the UDP socket to close', async () => {
    const receiver = new PushReceiver(makeHostReactor());
    await receiver.ready();
    const server = (receiver as any)._server;
    let socketClosed = false;
    server.once('close', () => {
      socketClosed = true;
    });

    await waitFor(receiver.close());
    assert.strictEqual(socketClosed, true);
    assert.strictEqual((receiver as any)._server, null);

    await waitFor(receiver.close());
    assert.strictEqual((receiver as any)._server, null);
  });

  it('LC-07: close during socket error recovery settles the pending close', async () => {
    const receiver = new PushReceiver(makeHostReactor());
    await receiver.ready();
    const firstPort = receiver.udpPort;
    assert.ok(firstPort > 0);

    let closePromise: Promise<void> | null = null;
    let reportError!: (error: Error) => void;
    const errorObserved = new Promise<Error>((resolve) => {
      reportError = resolve;
    });
    receiver.on('error', (error: Error) => {
      reportError(error);
      closePromise = receiver.close();
    });

    const server = (receiver as any)._server;
    server.emit('error', new Error('mock socket error'));

    const error = await waitFor(errorObserved);
    assert.strictEqual(error.name, 'PushReceiverError');
    assert.ok(closePromise);
    await waitFor(closePromise);
    await waitFor(receiver.close());
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.strictEqual((receiver as any)._server, null);
    assert.strictEqual(receiver.listenerCount('close'), 0);
  });

  it('LC-06: ignores packets after close without processing or emitting errors', async () => {
    let processed = 0;
    const receiver = new PushReceiver(
      makeHostReactor({
        processServiceJSON() {
          processed += 1;
        },
      }),
    );
    await receiver.ready();
    const errors: Error[] = [];
    receiver.on('error', (error: Error) => errors.push(error));

    await waitFor(receiver.close());
    (receiver as any)._handlePushMessage(
      Buffer.from(JSON.stringify({ type: 'dom', data: '{}', lastRefTime: 1 })),
      { address: '127.0.0.1', port: 1 },
    );

    assert.strictEqual(processed, 0);
    assert.deepStrictEqual(errors, []);
  });
});
