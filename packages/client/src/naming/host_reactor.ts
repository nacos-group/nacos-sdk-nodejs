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
const Base = require('sdk-base');
const assert = require('assert');
const equals = require('equals');

import { ServiceInfo } from './service_info';
import { PushReceiver } from './push_receiver';
import { NacosConnectionError, NacosServerError } from '../common/errors';
import { Host } from './interface';
import {
  NAMING_DEFAULT_CLUSTER_NAME,
  DEFAULT_DELAY,
  DEFAULT_GROUP,
  SERVICE_INFO_SPLITER,
} from './const';
import { getGroupedName } from './utils';

interface FutureTask {
  timer: any;
  lastRefTime: number;
}

interface GrpcListenerEntry {
  listener: (hosts: Host[]) => void;
  clusters: string;
  /** Last hosts delivered to this listener, after its cluster filter. */
  last?: Host[];
}

/** A view accepted from a subscribe response or a push. */
export interface NamingView {
  name?: string;
  groupName?: string;
  clusters?: string;
  cacheMillis?: number;
  hosts?: Host[] | null;
  lastRefTime?: number;
  checksum?: string;
}

/** Local cluster filter; subscriptions always carry the full view (Naming 4). */
export function filterHostsByClusters(hosts: Host[], clusters: string): Host[] {
  const wanted = (clusters || '')
    .split(',')
    .map((cluster) => cluster.trim())
    .filter(Boolean);
  if (wanted.length === 0) return hosts;
  return hosts.filter((host) => wanted.includes(host.clusterName || NAMING_DEFAULT_CLUSTER_NAME));
}

export class HostReactor extends Base {
  private _serviceInfoMap: Map<string, ServiceInfo>;
  private _updatingSet: Set<string>;
  private _updateErrors: Map<string, Error>;
  private _futureMap: Map<string, FutureTask>;
  private _pushReceiver: PushReceiver | null;
  private _subscriptionKeys: Set<string>;
  private _grpcListeners: Map<string, GrpcListenerEntry[]>;
  private _pendingCancels: Set<() => void>;
  private _closed: boolean;

  constructor(options: any = {}) {
    assert(options.logger, '[HostReactor] options.logger is required');
    assert(options.serverProxy, '[HostReactor] options.serverProxy is required');
    super(Object.assign({}, options, { initMethod: '_init' }));

    this._serviceInfoMap = new Map();
    this._updatingSet = new Set();
    this._updateErrors = new Map();
    this._futureMap = new Map();
    this._subscriptionKeys = new Set();
    this._grpcListeners = new Map();
    this._pendingCancels = new Set();
    this._closed = false;
    // HTTP reactors open a UDP socket; `pushReceiver: false` keeps unit tests off the network.
    this._pushReceiver =
      options.transport === 'grpc' || options.pushReceiver === false
        ? null
        : new PushReceiver(this);
  }

  get logger(): any {
    return this.options.logger;
  }

  get serverProxy(): any {
    return this.options.serverProxy;
  }

  get getServiceInfoMap(): Record<string, ServiceInfo> {
    const map: Record<string, ServiceInfo> = {};
    for (const key of this._serviceInfoMap.keys()) {
      map[key] = this._serviceInfoMap.get(key)!;
    }
    return map;
  }

  async _init(): Promise<void> {
    const waits: Promise<void>[] = [this.serverProxy.ready()];
    if (this._pushReceiver) {
      waits.push(this._pushReceiver.ready());
    }
    await Promise.all(waits);
  }

  private _waitForEvent(eventName: string, timeout = 30000): Promise<any> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let cancel: () => void = () => {};
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.removeListener(eventName, handler);
        this._pendingCancels.delete(cancel);
      };
      cancel = () => {
        cleanup();
        reject(new NacosConnectionError('[HostReactor] client is closed'));
      };
      function handler(data: any) {
        cleanup();
        resolve(data);
      }
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timeout waiting for event ${eventName}`));
      }, timeout);
      timer.unref?.();
      this._pendingCancels.add(cancel);
      this.once(eventName, handler);
    });
  }

  private _waitWithClose<T>(task: Promise<T>): Promise<T> {
    if (this._closed) {
      return Promise.reject(new NacosConnectionError('[HostReactor] client is closed'));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        this._pendingCancels.delete(cancel);
        callback();
      };
      const cancel = () => {
        if (settled) return;
        settled = true;
        this._pendingCancels.delete(cancel);
        reject(new NacosConnectionError('[HostReactor] client is closed'));
      };
      this._pendingCancels.add(cancel);
      task.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  }

  processServiceJSON(json: string): ServiceInfo | undefined {
    if (this._closed) {
      return undefined;
    }
    const data = JSON.parse(json);
    const serviceInfo = new ServiceInfo(data);
    const oldService = this._serviceInfoMap.get(serviceInfo.getKey());
    if (!serviceInfo.isValid) {
      return oldService;
    }

    serviceInfo.jsonFromServer = json;
    if (oldService) {
      if (oldService.lastRefTime > serviceInfo.lastRefTime) {
        this.logger.warn(
          '[HostReactor] out of date data received, old-t: %s, new-t: ',
          oldService.lastRefTime,
          serviceInfo.lastRefTime,
        );
      }

      this._serviceInfoMap.set(serviceInfo.getKey(), serviceInfo);

      const oldHostMap = new Map<string, Host>();
      for (const host of oldService.hosts) {
        const key = host.ip + ':' + host.port;
        oldHostMap.set(key, host);
      }

      const modHosts: Host[] = [];
      const newHosts: Host[] = [];
      const remvHosts: Host[] = [];

      const newHostMap = new Map<string, Host>();
      for (const host of serviceInfo.hosts) {
        const key = host.ip + ':' + host.port;
        newHostMap.set(key, host);

        if (oldHostMap.has(key) && !equals(host, oldHostMap.get(key))) {
          modHosts.push(host);
          continue;
        }

        if (!oldHostMap.has(key)) {
          newHosts.push(host);
          continue;
        }
      }

      for (const key of oldHostMap.keys()) {
        if (newHostMap.has(key)) continue;

        if (!newHostMap.has(key)) {
          remvHosts.push(oldHostMap.get(key)!);
          continue;
        }
      }

      if (newHosts.length) {
        this.logger.info(
          '[HostReactor] new ips(%d) service: %s -> %j',
          newHosts.length,
          serviceInfo.name,
          newHosts,
        );
      }
      if (remvHosts.length) {
        this.logger.info(
          '[HostReactor] removed ips(%d) service: %s -> %j',
          remvHosts.length,
          serviceInfo.name,
          remvHosts,
        );
      }
      if (modHosts.length) {
        this.logger.info(
          '[HostReactor] modified ips(%d) service: %s -> %j',
          modHosts.length,
          serviceInfo.name,
          modHosts,
        );
      }

      if (newHosts.length || remvHosts.length || modHosts.length) {
        this.emit(`${serviceInfo.getKey()}_changed`, serviceInfo.hosts, serviceInfo);
        // TODO: local cache
      } else if (oldHostMap.size === 0) {
        this.emit(`${serviceInfo.getKey()}_changed`, serviceInfo.hosts, serviceInfo);
      }
    } else {
      this._serviceInfoMap.set(serviceInfo.getKey(), serviceInfo);
      this.emit(`${serviceInfo.getKey()}_changed`, serviceInfo.hosts, serviceInfo);
      // TODO: local cache
    }
    return serviceInfo;
  }

  /**
   * One cache entry per grouped service for gRPC, holding all clusters
   * (Naming 4). HTTP keeps its 2.6.x cluster key.
   */
  private _defaultClusters(): string {
    return this.options.transport === 'grpc' ? '' : NAMING_DEFAULT_CLUSTER_NAME;
  }

  _getKey(param: { serviceName: string; clusters?: string }): string {
    const serviceName = param.serviceName;
    if (this.options.transport === 'grpc') {
      return ServiceInfo.getKey(serviceName);
    }
    const clusters = param.clusters || this._defaultClusters();
    return ServiceInfo.getKey(serviceName, clusters);
  }

  get subscriptionManager(): any {
    return this.options.subscriptionManager || null;
  }

  /** Reports whether the cache holds a usable view, separate from subscription state. */
  hasUsableView(serviceName: string): boolean {
    return !this._closed && this._serviceInfoMap.has(ServiceInfo.getKey(serviceName));
  }

  /**
   * The single cache path for a gRPC subscribe response or push (Naming 4).
   * A missing `hosts` is ignored; an empty array is a valid view. Listeners are
   * notified only when their own cluster-filtered view changed, and notification
   * runs outside the caller's stack so an ACK never waits for a listener.
   */
  acceptView(
    view: NamingView | null | undefined,
    _meta: { source: 'push' | 'subscribe'; epoch?: number } = { source: 'subscribe' },
  ): ServiceInfo | undefined {
    if (this._closed || !view) return undefined;
    const hosts = view.hosts;
    if (hosts === undefined || hosts === null || !Array.isArray(hosts)) {
      return undefined;
    }
    const name = this._groupedViewName(view);
    if (!name) return undefined;

    const serviceInfo = new ServiceInfo({
      name,
      groupName: view.groupName,
      clusters: '',
      cacheMillis: view.cacheMillis,
      hosts,
      lastRefTime: view.lastRefTime,
      checksum: view.checksum,
    });
    this._serviceInfoMap.set(ServiceInfo.getKey(name), serviceInfo);

    const entries = this._grpcListeners.get(name);
    if (!entries || entries.length === 0) {
      return serviceInfo;
    }
    for (const entry of entries) {
      const filtered = filterHostsByClusters(hosts, entry.clusters);
      if (entry.last !== undefined && equals(entry.last, filtered)) {
        continue;
      }
      entry.last = filtered;
      this._deliver(entry, name, filtered);
    }
    return serviceInfo;
  }

  private _groupedViewName(view: NamingView): string {
    const name = view.name || '';
    if (!name) return '';
    if (name.includes(SERVICE_INFO_SPLITER)) return name;
    return getGroupedName(name, view.groupName || DEFAULT_GROUP);
  }

  private _deliver(entry: GrpcListenerEntry, serviceName: string, hosts: Host[]): void {
    setImmediate(() => {
      if (this._closed) return;
      const entries = this._grpcListeners.get(serviceName);
      if (!entries || entries.indexOf(entry) < 0) return;
      try {
        const result = entry.listener(hosts) as unknown;
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          (result as Promise<unknown>).catch((error) => this.emit('error', error));
        }
      } catch (error) {
        this.emit('error', error);
      }
    });
  }

  subscribe(
    param: { serviceName: string; clusters?: string },
    listener: (hosts: Host[]) => void,
  ): void {
    if (this.options.transport === 'grpc') {
      this._subscribeGrpc(param.serviceName, param.clusters || '', listener);
      return;
    }
    if (this._closed) return;
    const key = this._getKey(param);
    const serviceInfo = this._serviceInfoMap.get(key);
    if (serviceInfo) {
      setImmediate(() => {
        if (this._closed) return;
        listener(serviceInfo.hosts);
      });
    } else {
      const clusters = param.clusters || this._defaultClusters();
      this.getServiceInfo(param.serviceName, clusters).catch((err) => {
        if (this._closed) return;
        this.emit('error', err);
        // The listener stays registered, so keep a background refresh alive after
        // the cold failure instead of leaving the subscription without updates.
        this._scheduleUpdateIfAbsent(param.serviceName, clusters);
      });
    }
    this._subscriptionKeys.add(key);
    this.on(key + '_changed', listener);
  }

  private _subscribeGrpc(
    serviceName: string,
    clusters: string,
    listener: (hosts: Host[]) => void,
  ): void {
    if (this._closed) return;
    const key = ServiceInfo.getKey(serviceName);
    let entries = this._grpcListeners.get(serviceName);
    if (!entries) {
      entries = [];
      this._grpcListeners.set(serviceName, entries);
    }
    const entry: GrpcListenerEntry = { listener, clusters };
    entries.push(entry);
    this._subscriptionKeys.add(key);

    // The first delivery uses the current view even when it is empty (Naming 5).
    const cached = this._serviceInfoMap.get(key);
    if (cached) {
      const filtered = filterHostsByClusters(cached.hosts, clusters);
      entry.last = filtered;
      this._deliver(entry, serviceName, filtered);
    }
    this.subscriptionManager.addListener(serviceName, clusters);
  }

  unSubscribe(
    param: { serviceName: string; clusters?: string },
    listener?: (hosts: Host[]) => void,
  ): void {
    if (this.options.transport === 'grpc') {
      this._unSubscribeGrpc(param.serviceName, param.clusters || '', listener);
      return;
    }
    const key = this._getKey(param);
    if (listener) {
      this.removeListener(key + '_changed', listener);
    } else {
      this.removeAllListeners(key + '_changed');
    }
    if (this.listenerCount(key + '_changed') === 0) {
      this._subscriptionKeys.delete(key);
    }
  }

  private _unSubscribeGrpc(
    serviceName: string,
    clusters: string,
    listener?: (hosts: Host[]) => void,
  ): void {
    const key = ServiceInfo.getKey(serviceName);
    const entries = this._grpcListeners.get(serviceName);
    let removed = 0;
    if (entries) {
      if (listener) {
        const index = entries.findIndex(
          (entry) => entry.listener === listener && entry.clusters === clusters,
        );
        if (index >= 0) {
          entries.splice(index, 1);
          removed = 1;
        }
      } else {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          if (entries[i].clusters === clusters) {
            entries.splice(i, 1);
            removed += 1;
          }
        }
      }
      if (entries.length === 0) {
        this._grpcListeners.delete(serviceName);
      }
    }
    for (let i = 0; i < removed; i += 1) {
      this.subscriptionManager.removeListener(serviceName, clusters);
    }
    if (!this._grpcListeners.has(serviceName)) {
      this._subscriptionKeys.delete(key);
    }
  }

  async getServiceInfoDirectlyFromServer(
    serviceName: string,
    clusters: string = this._defaultClusters(),
  ): Promise<ServiceInfo | null> {
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    if (this.options.transport === 'grpc') {
      // subscribe=false never writes the cache or touches the subscription (Naming 3).
      const info = await this.serverProxy.queryView(serviceName);
      if (this._closed) {
        throw new NacosConnectionError('[HostReactor] client is closed');
      }
      if (!info || !Array.isArray(info.hosts)) {
        throw new NacosServerError(
          `[HostReactor] query response has no usable view for ${serviceName}`,
        );
      }
      const data = info;
      const name = this._groupedViewName({
        name: data.name || serviceName,
        groupName: data.groupName,
      });
      if (!name) return null;
      return new ServiceInfo({
        name,
        groupName: data.groupName,
        clusters: '',
        cacheMillis: data.cacheMillis,
        hosts: data.hosts,
        lastRefTime: data.lastRefTime,
        checksum: data.checksum,
      });
    }
    const result = await this._waitWithClose<string>(
      this.serverProxy.queryList(serviceName, clusters, 0, false),
    );
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    if (result) {
      return this.processServiceJSON(result) || null;
    }
    return null;
  }

  async getServiceInfo(
    serviceName: string,
    clusters: string = this._defaultClusters(),
  ): Promise<ServiceInfo | undefined> {
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    if (this.options.transport === 'grpc') {
      return this._getGrpcServiceInfo(serviceName);
    }
    const key = ServiceInfo.getKey(serviceName, clusters);
    // TODO: failover

    const serviceInfo = this._serviceInfoMap.get(key);
    if (!serviceInfo) {
      if (this.options.transport !== 'grpc') {
        // Legacy HTTP reports a cold failure through `error` and resolves with
        // an empty view; only gRPC propagates the failure to the caller.
        return await this._getColdHttpServiceInfo(serviceName, clusters, key);
      }
      if (this._updatingSet.has(key)) {
        // Share the in-flight cold fetch; its failure is replayed to every waiter.
        await this._waitForEvent(`${key}_updated`);
        if (this._closed) {
          throw new NacosConnectionError('[HostReactor] client is closed');
        }
        const updateError = this._updateErrors.get(key);
        if (updateError) {
          // Keep the error until the next cold start or close, so every waiter
          // of this failed fetch observes the same rejection.
          throw updateError;
        }
      } else {
        this._updateErrors.delete(key);
        this._updatingSet.add(key);
        try {
          // With nothing cached, the caller must see the discovery failure (Impl spec §9.2).
          await this.updateServiceNow(serviceName, clusters, true);
        } catch (err) {
          const updateError = err as Error;
          this._updateErrors.set(key, updateError);
          throw updateError;
        } finally {
          this._updatingSet.delete(key);
          this.emit(`${key}_updated`);
        }
      }
    } else if (this._updatingSet.has(key)) {
      // wait for updating to complete
      await this._waitForEvent(`${key}_changed`);
      if (this._closed) {
        throw new NacosConnectionError('[HostReactor] client is closed');
      }
    }
    this._scheduleUpdateIfAbsent(serviceName, clusters);
    return this._serviceInfoMap.get(key);
  }

  private async _getGrpcServiceInfo(serviceName: string): Promise<ServiceInfo | undefined> {
    const key = ServiceInfo.getKey(serviceName);
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    try {
      // Discovery with subscribe=true also ensures the server subscription,
      // even when a cached view already exists (Naming 3).
      await this.subscriptionManager.ensureSubscribed(serviceName);
    } catch (err) {
      if (this._closed) {
        throw new NacosConnectionError('[HostReactor] client is closed');
      }
      const cached = this._serviceInfoMap.get(key);
      if (cached) return cached;
      throw err;
    }
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    const cached = this._serviceInfoMap.get(key);
    if (!cached) {
      // A subscription response without a usable view is not an empty service.
      throw new NacosServerError(
        `[HostReactor] subscription response has no usable view for serviceName=${serviceName}`,
      );
    }
    return cached;
  }

  private async _getColdHttpServiceInfo(
    serviceName: string,
    clusters: string,
    key: string,
  ): Promise<ServiceInfo | undefined> {
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    if (!this._serviceInfoMap.has(key)) {
      this._serviceInfoMap.set(
        key,
        new ServiceInfo({
          name: serviceName,
          clusters,
          hosts: [],
        }),
      );
    }
    if (this._updatingSet.has(key)) {
      await this._waitForEvent(`${key}_updated`);
    } else {
      this._updatingSet.add(key);
      try {
        await this._waitWithClose(this.updateServiceNow(serviceName, clusters));
      } finally {
        this._updatingSet.delete(key);
        if (!this._closed) {
          this.emit(`${key}_updated`);
        }
      }
    }
    if (this._closed) {
      throw new NacosConnectionError('[HostReactor] client is closed');
    }
    this._scheduleUpdateIfAbsent(serviceName, clusters);
    return this._serviceInfoMap.get(key);
  }

  async updateServiceNow(
    serviceName: string,
    clusters: string,
    propagateFailure = false,
  ): Promise<void> {
    try {
      const udpPort = this._pushReceiver ? this._pushReceiver.udpPort : 0;
      const result = await this.serverProxy.queryList(serviceName, clusters, udpPort, false);
      if (result) {
        this.processServiceJSON(result);
      }
      this.logger.debug(
        '[HostReactor] updateServiceNow() serviceName: %s, clusters: %s, result: %s',
        serviceName,
        clusters,
        result,
      );
    } catch (err) {
      (err as any).message =
        'failed to update serviceName: ' + serviceName + ', caused by: ' + (err as any).message;
      if (propagateFailure) {
        throw err;
      }
      if (this._closed) return;
      if ((err as any).status === 404) {
        this.logger.warn((err as any).message);
      } else {
        this.emit('error', err);
      }
    }
  }

  async refreshOnly(serviceName: string, clusters: string): Promise<void> {
    try {
      const udpPort = this._pushReceiver ? this._pushReceiver.udpPort : 0;
      await this.serverProxy.queryList(serviceName, clusters, udpPort, false);
    } catch (err) {
      (err as any).message =
        'failed to update serviceName: ' + serviceName + ', caused by: ' + (err as any).message;
      if (!this._closed) {
        this.emit('error', err);
      }
    }
  }

  _scheduleUpdateIfAbsent(serviceName: string, clusters: string): void {
    if (this._closed || this.options.transport === 'grpc') {
      // gRPC has no polling; subscribe, push and redo keep the view current.
      return;
    }
    const key = ServiceInfo.getKey(serviceName, clusters);
    if (this._futureMap.has(key)) {
      return;
    }
    // first update delayed by 1s
    const timer = setTimeout(() => {
      this._doUpdate(serviceName, clusters).catch((err: any) => {
        if (!this._closed) {
          this.emit('error', err);
        }
      });
    }, 1000);
    timer.unref?.();
    const task: FutureTask = {
      timer,
      lastRefTime: Infinity,
    };
    this._futureMap.set(key, task);
  }

  async _doUpdate(serviceName: string, clusters: string): Promise<void> {
    if (this._closed) {
      return;
    }
    const key = ServiceInfo.getKey(serviceName, clusters);
    const task = this._futureMap.get(key);
    if (!task) return;

    const serviceInfo = this._serviceInfoMap.get(key);
    if (!serviceInfo || serviceInfo.lastRefTime <= task.lastRefTime) {
      await this.updateServiceNow(serviceName, clusters);
    } else {
      this.logger.debug(
        '[HostReactor] refreshOnly, serviceInfo.lastRefTime: %s, task.lastRefTime: %s, serviceName: %s, clusters: %s',
        serviceInfo.lastRefTime,
        task.lastRefTime,
        serviceName,
        clusters,
      );
      // if serviceName already updated by push, we should not override it
      // since the push data may be different from pull through force push
      await this.refreshOnly(serviceName, clusters);
    }

    if (this._closed || !this._futureMap.has(key)) {
      return;
    }
    const currentServiceInfo = this._serviceInfoMap.get(key);
    let delay = DEFAULT_DELAY;
    if (currentServiceInfo) {
      delay = currentServiceInfo.cacheMillis;
      task.lastRefTime = currentServiceInfo.lastRefTime;
    }
    const timer = setTimeout(() => {
      this._doUpdate(serviceName, clusters).catch((err: any) => {
        if (!this._closed) {
          this.emit('error', err);
        }
      });
    }, delay);
    timer.unref?.();
    task.timer = timer;
    this._futureMap.set(key, task);
  }

  async _close(): Promise<void> {
    this._closed = true;
    const cancels = [...this._pendingCancels];
    this._pendingCancels.clear();
    for (const cancel of cancels) {
      cancel();
    }
    if (this._pushReceiver) {
      this._pushReceiver.close();
    }
    this._updatingSet.clear();
    this._updateErrors.clear();

    for (const key of this._futureMap.keys()) {
      const task = this._futureMap.get(key)!;
      clearTimeout(task.timer);
    }
    // Fix #130: _close() was calling unSubscribe(key) with a raw string key.
    // Now correctly removes all listeners via removeAllListeners(key + '_changed').
    // A cold failure has no cache entry, so the subscription set also contributes.
    const changedKeys = new Set([...this._subscriptionKeys, ...this._serviceInfoMap.keys()]);
    for (const key of changedKeys) {
      this.removeAllListeners(key + '_changed');
    }
    this._subscriptionKeys.clear();
    this._grpcListeners.clear();
    this._serviceInfoMap.clear();
    this._futureMap.clear();
  }
}
