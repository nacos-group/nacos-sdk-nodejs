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

export interface ScheduledTimer {
  id: number;
  callback: () => void;
  scheduledAt: number;
  delay: number;
  due: number;
  cleared: boolean;
  unref?: () => void;
}

/**
 * Deterministic timer implementation for pipeline tests. Timers only fire when
 * `advance()` moves virtual time past their due time.
 */
export class FakeClock {
  now = 0;
  private nextId = 1;
  timers: ScheduledTimer[] = [];
  setTimeout = (callback: () => void, ms: number): NodeJS.Timeout => {
    const timer: ScheduledTimer = {
      id: this.nextId++,
      callback,
      scheduledAt: this.now,
      delay: ms,
      due: this.now + ms,
      cleared: false,
    };
    this.timers.push(timer);
    return timer as unknown as NodeJS.Timeout;
  };
  clearTimeout = (handle: NodeJS.Timeout): void => {
    const t = handle as unknown as ScheduledTimer;
    if (t) t.cleared = true;
  };
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const next = this.timers
        .filter((t) => !t.cleared && t.due <= target)
        .sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!next) break;
      this.now = next.due;
      next.cleared = true;
      next.callback();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.now = target;
  }
}

export async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}
