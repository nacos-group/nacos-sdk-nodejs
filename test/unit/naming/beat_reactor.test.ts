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
import * as mm from 'mm';
import { BeatReactor } from '../../../packages/client/src/naming/beat_reactor';

interface FakeTimer {
  callback: () => void;
  interval: number;
  unreferenced: boolean;
  unref(): void;
}

interface ReactorInternals {
  _beatTimer: FakeTimer | null;
  _beatResolve: (() => void) | null;
}

function fixture() {
  const timers = new Set<FakeTimer>();
  mm(global, 'setTimeout', (callback: () => void, interval: number): FakeTimer => {
    const timer: FakeTimer = {
      callback,
      interval,
      unreferenced: false,
      unref() {
        this.unreferenced = true;
      },
    };
    timers.add(timer);
    return timer;
  });
  mm(global, 'clearTimeout', (timer: FakeTimer): void => {
    timers.delete(timer);
  });
  const start = BeatReactor.prototype._startBeat;
  mm(BeatReactor.prototype, '_startBeat', async () => {});
  let completeBeat: (interval: number) => void = () => {};
  const response = new Promise<number>((resolve) => {
    completeBeat = resolve;
  });
  const requests: unknown[] = [];
  const reactor = new BeatReactor({
    serverProxy: {
      sendBeat(beat: unknown) {
        requests.push(beat);
        return response;
      },
    },
  });
  const beat = {
    ip: '10.0.0.1',
    port: 8080,
    serviceName: 'service',
    scheduled: false,
    cluster: 'DEFAULT',
    weight: 1,
    metadata: {},
  };
  reactor.addBeatInfo('service', beat);
  let loopFinished = false;
  const loop = start.call(reactor).then(() => {
    loopFinished = true;
  });
  async function waitForTimer(timeout = 1000): Promise<FakeTimer> {
    const deadline = Date.now() + timeout;
    while (!timers.size && Date.now() < deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const timer: FakeTimer | undefined = timers.values().next().value;
    if (!timer) {
      throw new Error('heartbeat sleep timer was not scheduled');
    }
    return timer;
  }
  return {
    reactor,
    internals: reactor as unknown as ReactorInternals,
    beat,
    loop,
    timers,
    completeBeat,
    requests,
    waitForTimer,
    loopFinished: () => loopFinished,
  };
}

describe('HTTP heartbeat lifecycle', () => {
  afterEach(() => mm.restore());

  it('LC-07: unrefs the heartbeat sleep timer and cancels it on close', async () => {
    const test = fixture();
    assert.equal(test.requests.length, 1);
    assert.equal(test.beat.scheduled, true);

    test.completeBeat(2500);
    const timer = await test.waitForTimer();
    assert.equal(timer.interval, 2500);
    assert.equal(timer.unreferenced, true);
    assert.equal(test.timers.size, 1);

    await test.reactor.close();
    assert.equal(test.timers.size, 0);
    assert.equal(test.internals._beatTimer, null);
    assert.equal(test.internals._beatResolve, null);

    await test.loop;
    assert.equal(test.loopFinished(), true);
    assert.equal(test.requests.length, 1);
    assert.equal(test.beat.scheduled, false);
  });

  it('LC-06: close during an in-flight beat schedules no next timer', async () => {
    const test = fixture();
    assert.equal(test.requests.length, 1);
    assert.equal(test.beat.scheduled, true);

    await test.reactor.close();
    assert.equal(test.timers.size, 0);
    test.completeBeat(2500);
    await test.loop;

    assert.equal(test.loopFinished(), true);
    assert.equal(test.timers.size, 0);
    assert.equal(test.internals._beatTimer, null);
    assert.equal(test.internals._beatResolve, null);
    assert.equal(test.requests.length, 1);
    assert.equal(test.beat.scheduled, false);
  });
});
