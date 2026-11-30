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

interface Timer {
  callback: () => void;
  interval: number;
  unreferenced: boolean;
  unref(): void;
}

function fixture() {
  const timers = new Set<Timer>();
  let timerCreated!: (timer: Timer) => void;
  const nextTimer = new Promise<Timer>((resolve) => {
    timerCreated = resolve;
  });
  mm(global, 'setTimeout', (callback: () => void, interval: number) => {
    const timer: Timer = {
      callback,
      interval,
      unreferenced: false,
      unref() {
        this.unreferenced = true;
      },
    };
    timers.add(timer);
    timerCreated(timer);
    return timer;
  });
  mm(global, 'clearTimeout', (timer: Timer) => {
    timers.delete(timer);
  });
  const start = BeatReactor.prototype._startBeat;
  mm(BeatReactor.prototype, '_startBeat', async () => {});
  let completeBeat!: (interval: number) => void;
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
  const loop = start.call(reactor);
  return { reactor, beat, loop, timers, nextTimer, completeBeat, requests };
}

function state(reactor: BeatReactor) {
  return reactor as unknown as {
    _isClosed: boolean;
    _isRunning: boolean;
    _dom2Beat: Map<string, unknown>;
    _sleepTimer: unknown;
    _sleepResolve: unknown;
  };
}

describe('heartbeat lifecycle', () => {
  afterEach(() => mm.restore());

  it('LC-07: a heartbeat completing after close cannot create a new timer', async () => {
    const test = fixture();
    try {
      assert.equal(test.requests.length, 1);
      assert.equal(test.beat.scheduled, true);
      await test.reactor.close();
      assert.equal(test.timers.size, 0);
      test.completeBeat(2500);
      const outcome = await Promise.race([
        test.loop.then(() => 'stopped'),
        test.nextTimer.then(() => 'timer-created'),
      ]);
      assert.equal(outcome, 'stopped');
      assert.equal(test.timers.size, 0);
      assert.equal(test.beat.scheduled, false);
      assert.equal(state(test.reactor)._isClosed, true);
      assert.equal(state(test.reactor)._isRunning, false);
      assert.equal(state(test.reactor)._dom2Beat.size, 0);
      assert.equal(state(test.reactor)._sleepTimer, null);
      assert.equal(state(test.reactor)._sleepResolve, null);
    } finally {
      await test.reactor.close();
      test.completeBeat(2500);
      for (const timer of test.timers) {
        test.timers.delete(timer);
        timer.callback();
      }
      await test.loop;
    }
  });

  it('LC-07: close cancels and wakes an existing unreferenced heartbeat timer', async () => {
    const test = fixture();
    try {
      test.completeBeat(2500);
      const timer = await test.nextTimer;
      assert.equal(timer.interval, 2500);
      assert.equal(timer.unreferenced, true);
      assert.equal(test.timers.size, 1);
      assert.equal(test.beat.scheduled, false);
      await test.reactor.close();
      await test.loop;
      await test.reactor.close();
      assert.equal(test.timers.size, 0);
      assert.equal(test.requests.length, 1);
      assert.equal(state(test.reactor)._dom2Beat.size, 0);
      assert.equal(state(test.reactor)._sleepTimer, null);
      assert.equal(state(test.reactor)._sleepResolve, null);
      assert.equal(state(test.reactor)._isRunning, false);
    } finally {
      await test.reactor.close();
      test.completeBeat(2500);
      for (const timer of test.timers) {
        test.timers.delete(timer);
        timer.callback();
      }
      await test.loop;
    }
  });
});
