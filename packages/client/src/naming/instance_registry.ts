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

import { Instance } from './instance';
import { splitGroupedName } from './utils';

/** Key of one instance inside a per-service desired set. */
export type InstanceKey = string;

/** A FIFO chain per grouped service, so complete-set requests cannot interleave. */
export class ServiceQueue {
  private tail: Promise<void> = Promise.resolve();
  private pendingTasks = 0;

  get pending(): number {
    return this.pendingTasks;
  }

  run<T>(task: () => Promise<T> | T): Promise<T> {
    this.pendingTasks += 1;
    const start = (): Promise<T> => Promise.resolve().then(task);
    const result = this.tail.then(start, start).finally(() => {
      this.pendingTasks -= 1;
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export function instanceKey(instance: Instance): InstanceKey {
  return `${instance.ip}:${instance.port}`;
}

export interface InstanceSetState {
  /** Grouped service name, the registry key. */
  serviceName: string;
  baseServiceName: string;
  groupName: string;
  desired: Map<InstanceKey, Instance>;
  /** Members whose remote removal was requested and is not yet confirmed. */
  removal: Map<InstanceKey, Instance>;
  batched: boolean;
  registered: boolean;
  dirty: boolean;
  revision: number;
  epoch: number;
  queue: ServiceQueue;
  redoQueued: boolean;
  closed: boolean;
}

/**
 * Holds the desired instance set for every grouped service and the per-service
 * request queue. It records intent only; sending and redo belong to the delegate
 * and the redo service.
 */
export class NamingInstanceRegistry {
  private readonly states = new Map<string, InstanceSetState>();

  register(serviceName: string, groupName: string, instance: Instance): InstanceSetState {
    const state = this.stateFor(serviceName, groupName);
    const key = instanceKey(instance);
    state.desired.set(key, instance);
    state.removal.delete(key);
    state.revision += 1;
    state.dirty = true;
    return state;
  }

  deregister(serviceName: string, groupName: string, instance: Instance): InstanceSetState {
    const state = this.stateFor(serviceName, groupName);
    const key = instanceKey(instance);
    state.desired.delete(key);
    state.removal.set(key, instance);
    state.revision += 1;
    state.dirty = true;
    // Naming 2.4: starting a removal keeps the confirmation until a connection
    // change or a confirmed removal clears it.
    return state;
  }

  batchRegister(serviceName: string, groupName: string, instances: Instance[]): InstanceSetState {
    const state = this.stateFor(serviceName, groupName);
    state.desired.clear();
    state.removal.clear();
    for (const instance of instances) {
      state.desired.set(instanceKey(instance), instance);
    }
    state.batched = true;
    state.revision += 1;
    state.dirty = true;
    return state;
  }

  batchDeregister(serviceName: string, groupName: string, instances: Instance[]): InstanceSetState {
    const state = this.stateFor(serviceName, groupName);
    for (const instance of instances) {
      const key = instanceKey(instance);
      state.desired.delete(key);
      state.removal.set(key, instance);
    }
    state.revision += 1;
    state.dirty = true;
    return state;
  }

  get(serviceName: string): InstanceSetState | undefined {
    return this.states.get(serviceName);
  }

  all(): InstanceSetState[] {
    return [...this.states.values()];
  }

  remove(serviceName: string): void {
    const state = this.states.get(serviceName);
    if (!state || state.registered || state.desired.size > 0 || state.queue.pending > 1) return;
    // Queued foreground calls still own the record and must reach the server.
    state.closed = true;
    this.states.delete(serviceName);
  }

  /** A connection change invalidates the confirmation on every record (6.1). */
  markDisconnected(epoch: number): void {
    for (const state of this.states.values()) {
      state.registered = false;
      state.epoch = epoch;
    }
  }

  close(): void {
    for (const state of this.states.values()) {
      state.closed = true;
    }
    this.states.clear();
  }

  private stateFor(serviceName: string, groupName: string): InstanceSetState {
    let state = this.states.get(serviceName);
    if (!state) {
      const parsed = splitGroupedName(serviceName);
      state = {
        serviceName,
        baseServiceName: parsed.serviceName,
        groupName: groupName || parsed.groupName,
        desired: new Map(),
        removal: new Map(),
        batched: false,
        registered: false,
        dirty: false,
        revision: 0,
        epoch: 0,
        queue: new ServiceQueue(),
        redoQueued: false,
        closed: false,
      };
      this.states.set(serviceName, state);
    }
    return state;
  }
}
