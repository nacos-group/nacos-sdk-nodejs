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
import * as urllib from 'urllib';
import { parseServerAddress } from '../address';
import {
  NacosAuthError,
  NacosConnectionError,
  NacosLoginResponseError,
  NacosServerError,
} from '../common/errors';
import { NacosLogger, NormalizedCommonOptions } from '../common/options';
import { calculateV4SigningKey, hmacSha1 } from './config_auth';

const LOGIN_V3_PATH = '/v3/auth/user/login';
const LOGIN_V1_PATH = '/v1/auth/users/login';
const DEFAULT_TOKEN_REFRESH_INTERVAL = 5000;
const RELOGIN_WINDOW_MS = 60000;
/** Refresh dynamic credentials this long before their expiration (HTTP default). */
const DEFAULT_CREDENTIALS_REFRESH_BEFORE_EXPIRY_MS = 3 * 60 * 1000;
const RAM_SECURITY_CREDENTIALS_URL =
  'http://100.100.100.200/latest/meta-data/ram/security-credentials/';
const V4_SIGNATURE_VERSION = 'v4';
const DEFAULT_GROUP = 'DEFAULT_GROUP';

const CONFIG_REQUEST_TYPES = new Set([
  'ConfigQueryRequest',
  'ConfigPublishRequest',
  'ConfigRemoveRequest',
  'ConfigBatchListenRequest',
]);

const NAMING_REQUEST_TYPES = new Set([
  'InstanceRequest',
  'ServiceQueryRequest',
  'SubscribeServiceRequest',
  'ServiceListRequest',
  'PersistentInstanceRequest',
  'BatchInstanceRequest',
]);

export interface RuntimeLogin {
  /** The server that answered the login, or the first candidate when there is no login. */
  server: string;
  headers: Record<string, string>;
}

/**
 * The runtime authentication seam. The runtime owns credentials, tokens and request
 * signatures; domain code never handles tokens or signatures.
 */
export interface RuntimeAuth {
  /**
   * Logs in against the first server that answers. Rejected credentials throw
   * `NacosAuthError`; an unreachable list throws `NacosConnectionError`.
   */
  login(servers: string[]): Promise<RuntimeLogin>;
  /** Metadata headers for the current connection and the targeted resource. */
  getHeaders?(
    module: 'config' | 'naming',
    requestType?: string,
    body?: any,
  ): Record<string, string>;
  /** A 401 or 403 from a request asks the token to be refreshed. */
  markTokenStale?(): void;
  close?(): void;
  on?(event: 'error', listener: (error: unknown) => void): unknown;
}

export interface RuntimeAuthRequestOptions {
  method: 'POST' | 'GET';
  data?: string;
  headers: Record<string, string>;
  timeout: number;
  dataType: 'text';
  ca?: string | Buffer;
  cert?: string | Buffer;
  key?: string | Buffer;
}

export interface RuntimeAuthResponse {
  status?: number;
  statusCode?: number;
  data?: unknown;
}

export type RuntimeAuthRequest = (
  url: string,
  options: RuntimeAuthRequestOptions,
) => Promise<RuntimeAuthResponse>;

export interface RuntimeAuthOptions {
  common: NormalizedCommonOptions;
  logger: NacosLogger;
  request?: RuntimeAuthRequest;
  /** Refreshes the token when its age reaches `tokenTtl - window`. */
  refreshIntervalMs?: number;
  now?: () => number;
  random?: () => number;
  /** Latest server list, used by the refresh timer. */
  getServers?: () => string[];
}

interface AliyunCredentials {
  accessKeyId?: string;
  accessKeySecret?: string;
  securityToken?: string;
  signatureRegionId?: string;
  expiration?: string | Date;
}

interface CredentialsCacheEntry {
  credentials: AliyunCredentials;
  expirationTime?: number;
}

const defaultRequest: RuntimeAuthRequest = async (url, options) =>
  (await urllib.request(url, options)) as RuntimeAuthResponse;

function firstNotEmpty(values: unknown[]): any {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

function toStatus(response: RuntimeAuthResponse | undefined): number {
  return response?.status ?? response?.statusCode ?? 0;
}

/**
 * Owns username/password login, token refresh and RAM-style request signing for
 * the gRPC runtime, shared by the Config and Naming domains.
 */
export class NacosRuntimeAuth extends EventEmitter implements RuntimeAuth {
  private readonly common: NormalizedCommonOptions;
  private readonly logger: NacosLogger;
  private readonly request: RuntimeAuthRequest;
  private readonly refreshIntervalMs: number;
  private readonly credentialsRefreshBeforeExpiryMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly getServers?: () => string[];

  private servers: string[] = [];
  private token: string | null = null;
  private tokenTtl = 0;
  private tokenWindow = 0;
  private obtainedAt = 0;
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing = false;
  private maintenanceRunning = false;
  private refreshRequested = false;
  private lastRefreshRequestAt = Number.NEGATIVE_INFINITY;
  private rejected: NacosAuthError | null = null;
  private credentials: AliyunCredentials = {};
  private credentialsExpirationTime: number | undefined;
  private readonly credentialsUrlCache = new Map<string, CredentialsCacheEntry>();
  private credentialsRefreshing = false;
  private closed = false;

  constructor(options: RuntimeAuthOptions) {
    super();
    this.common = options.common;
    this.logger = options.logger;
    this.request = options.request || defaultRequest;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_TOKEN_REFRESH_INTERVAL;
    this.credentialsRefreshBeforeExpiryMs =
      this.common.timeToRefreshInMillisecond ?? DEFAULT_CREDENTIALS_REFRESH_BEFORE_EXPIRY_MS;
    this.now = options.now || Date.now;
    this.random = options.random || Math.random;
    this.getServers = options.getServers;
  }

  async login(servers: string[]): Promise<RuntimeLogin> {
    this.ensureOpen();
    if (servers.length === 0) {
      throw new NacosConnectionError('No server is available for login');
    }
    this.servers = [...servers];
    await this.resolveCredentials();
    this.ensureOpen();

    // A username opts into login even when the password is empty; the server
    // rejects bad credentials and ready() must surface that rejection.
    if (!this.common.username) {
      this.ensureMaintenanceTimer();
      return { server: servers[0], headers: {} };
    }

    let lastError: unknown;
    for (const server of servers) {
      try {
        const result = await this.loginOnce(server);
        this.ensureOpen();
        if (result) {
          return result;
        }
        // A server answered without a token: authentication is off there. A
        // reconnect may follow a previous login, so drop the old token and its
        // refresh schedule before returning empty headers.
        this.clearToken();
        this.ensureMaintenanceTimer();
        return { server, headers: {} };
      } catch (error) {
        if (this.closed) {
          throw this.closedError();
        }
        if (error instanceof NacosAuthError) {
          throw error;
        }
        lastError = error;
      }
    }

    if (lastError instanceof NacosServerError) {
      throw lastError;
    }
    throw new NacosConnectionError('No server reachable for login', { cause: lastError });
  }

  getHeaders(
    module: 'config' | 'naming',
    requestType?: string,
    body?: any,
  ): Record<string, string> {
    if (this.rejected) {
      // A fresh instance keeps the server fields of the rejection.
      throw new NacosAuthError(this.rejected.message, {
        resultCode: this.rejected.resultCode,
        errorCode: this.rejected.errorCode,
        cause: this.rejected,
      });
    }
    const headers: Record<string, string> = {};
    if (this.token) {
      headers.accessToken = this.token;
    }
    if (!requestType || !body) {
      return headers;
    }
    if (module === 'config' && CONFIG_REQUEST_TYPES.has(requestType)) {
      Object.assign(headers, this.signConfigRequest(body));
    } else if (module === 'naming' && NAMING_REQUEST_TYPES.has(requestType)) {
      Object.assign(headers, this.signNamingRequest(body));
    }
    return headers;
  }

  markTokenStale(): void {
    if (this.closed || !this.token || this.rejected || this.refreshRequested) {
      return;
    }
    const now = this.now();
    if (now - this.lastRefreshRequestAt < RELOGIN_WINDOW_MS) {
      return;
    }
    this.lastRefreshRequestAt = now;
    this.refreshRequested = true;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stopRefreshTimer();
    this.credentialsUrlCache.clear();
    this.removeAllListeners('error');
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw this.closedError();
    }
  }

  private closedError(): NacosConnectionError {
    return new NacosConnectionError('auth is closed');
  }

  private async loginOnce(server: string): Promise<RuntimeLogin | null> {
    let response = await this.postLogin(server, LOGIN_V3_PATH);
    this.ensureOpen();
    let status = toStatus(response);
    if (status === 404 || status === 501) {
      response = await this.postLogin(server, LOGIN_V1_PATH);
      this.ensureOpen();
      status = toStatus(response);
    }

    if (status === 401 || status === 403) {
      throw new NacosAuthError(`login rejected with HTTP ${status}`, {
        resultCode: status,
        errorCode: status,
      });
    }
    if (status >= 400) {
      throw new NacosServerError(`login failed with HTTP ${status}`, {
        resultCode: status,
        errorCode: status,
      });
    }

    const token = this.readLoginResponse(response);
    if (token === null) {
      return null;
    }
    if (!this.storeToken(token.accessToken, token.tokenTtl)) {
      throw this.closedError();
    }
    return { server, headers: { accessToken: token.accessToken } };
  }

  private async postLogin(server: string, path: string): Promise<RuntimeAuthResponse> {
    const { host, port } = parseServerAddress(server);
    const tls = this.common.tls;
    const useTls = this.common.ssl || !!tls;
    const protocol = useTls ? 'https' : 'http';
    const url = `${protocol}://${host}:${port}/${this.common.contextPath}${path}`;
    const data = `username=${encodeURIComponent(this.common.username || '')}&password=${encodeURIComponent(this.common.password || '')}`;
    try {
      return await this.request(url, {
        method: 'POST',
        data,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: this.common.requestTimeout,
        dataType: 'text',
        ...(tls ? { ca: tls.ca, cert: tls.cert, key: tls.key } : {}),
      });
    } catch (error) {
      if (this.closed) {
        throw this.closedError();
      }
      this.logger.warn(
        '[NacosRuntimeAuth] login request to %s failed: %s',
        server,
        this.redact(error instanceof Error ? error.message : String(error)),
      );
      throw new NacosConnectionError('login request failed', { cause: error });
    }
  }

  /**
   * Parses `accessToken` and `tokenTtl`. Returns null when the server has
   * authentication turned off, so no header is sent and no refresh runs.
   */
  private readLoginResponse(
    response: RuntimeAuthResponse,
  ): { accessToken: string; tokenTtl: number } | null {
    if (typeof response.data !== 'string' || response.data.length === 0) {
      return null;
    }
    let json: { accessToken?: unknown; tokenTtl?: unknown };
    try {
      json = JSON.parse(response.data);
    } catch (_error) {
      // Never log the response body: it may contain a token.
      throw new NacosLoginResponseError('login response is not valid JSON', {
        resultCode: toStatus(response),
      });
    }
    if (typeof json.accessToken !== 'string' || json.accessToken.length === 0) {
      return null;
    }
    // A malformed TTL is a server fault, not a rejected credential. Startup
    // still fails, but a running refresh keeps its current token and retries.
    if (json.tokenTtl === undefined || json.tokenTtl === null || json.tokenTtl === '') {
      throw new NacosLoginResponseError('login response is missing tokenTtl', {
        resultCode: toStatus(response),
      });
    }
    const tokenTtl = Number(json.tokenTtl);
    if (!Number.isFinite(tokenTtl) || tokenTtl <= 0) {
      throw new NacosLoginResponseError('login response has an invalid tokenTtl', {
        resultCode: toStatus(response),
      });
    }
    return { accessToken: json.accessToken, tokenTtl };
  }

  private storeToken(accessToken: string, tokenTtl: number): boolean {
    if (this.closed) {
      return false;
    }
    this.token = accessToken;
    this.tokenTtl = tokenTtl;
    this.tokenWindow = this.generateTokenRefreshWindow(tokenTtl);
    this.obtainedAt = this.now();
    this.refreshRequested = false;
    this.rejected = null;
    this.ensureMaintenanceTimer();
    return true;
  }

  private clearToken(): void {
    this.token = null;
    this.tokenTtl = 0;
    this.tokenWindow = 0;
    this.obtainedAt = 0;
    this.refreshRequested = false;
    this.rejected = null;
    if (!this.hasDynamicCredentialSource()) {
      this.stopRefreshTimer();
    }
  }

  /** Random value in [ttl / 15, ttl / 10], so clients do not all refresh at once. */
  private generateTokenRefreshWindow(tokenTtl: number): number {
    const start = tokenTtl / 15;
    const end = tokenTtl / 10;
    return start + this.random() * (end - start);
  }

  /** One timer maintains both rotating credentials and the access token. */
  private ensureMaintenanceTimer(): void {
    if (this.closed || this.refreshIntervalMs <= 0 || this.refreshTimer) {
      return;
    }
    if (!this.token && !this.hasDynamicCredentialSource()) {
      return;
    }
    this.refreshTimer = setInterval(() => {
      void this.maintenanceTick();
    }, this.refreshIntervalMs);
    this.refreshTimer.unref?.();
  }

  private stopRefreshTimer(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private async maintenanceTick(): Promise<void> {
    if (this.closed || this.maintenanceRunning) {
      return;
    }
    this.maintenanceRunning = true;
    try {
      await this.refreshCredentialsIfNeeded();
      if (this.closed) {
        return;
      }
      await this.refreshTokenIfNeeded();
    } finally {
      this.maintenanceRunning = false;
    }
  }

  private async refreshCredentialsIfNeeded(): Promise<void> {
    if (this.closed || this.credentialsRefreshing || !this.hasDynamicCredentialSource()) {
      return;
    }
    if (
      this.common.cacheSecurityCredentials &&
      this.credentialsExpirationTime !== undefined &&
      this.credentialsExpirationTime - this.now() > this.credentialsRefreshBeforeExpiryMs
    ) {
      return;
    }
    this.credentialsRefreshing = true;
    try {
      await this.resolveCredentials();
    } catch (error) {
      if (this.closed) {
        return;
      }
      // Keep the previous credentials and try again on the next tick.
      this.logger.warn(
        '[NacosRuntimeAuth] credentials refresh failed: %s',
        this.redact(error instanceof Error ? error.message : String(error)),
      );
    } finally {
      this.credentialsRefreshing = false;
    }
  }

  private async refreshTokenIfNeeded(): Promise<void> {
    if (this.closed || !this.token || this.rejected || this.refreshing) {
      return;
    }
    const age = this.now() - this.obtainedAt;
    const threshold = (this.tokenTtl - this.tokenWindow) * 1000;
    if (!this.refreshRequested && age < threshold) {
      return;
    }
    this.refreshing = true;
    try {
      const servers = this.getServers ? this.getServers() : this.servers;
      const candidates = servers.length > 0 ? servers : this.servers;
      const result = await this.loginOnceFrom(candidates);
      this.ensureOpen();
      if (result && result.token) {
        this.storeToken(result.token.accessToken, result.token.tokenTtl);
      } else {
        // A refresh answer without a token means the server turned auth off.
        // Stop token refreshes so the 5s timer does not become a login loop.
        this.clearToken();
      }
    } catch (error) {
      if (this.closed) {
        return;
      }
      if (error instanceof NacosAuthError) {
        this.rejected = error;
        this.stopRefreshTimer();
        this.emitAuthError(error);
      } else {
        // Keep the current token and try again on the next check.
        this.logger.warn(
          '[NacosRuntimeAuth] token refresh failed: %s',
          this.redact(error instanceof Error ? error.message : String(error)),
        );
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async loginOnceFrom(
    servers: string[],
  ): Promise<{ server: string; token?: { accessToken: string; tokenTtl: number } } | null> {
    let lastError: unknown;
    for (const server of servers) {
      try {
        const response = await this.postLogin(server, LOGIN_V3_PATH);
        this.ensureOpen();
        const loginResponse = await (toStatus(response) === 404 || toStatus(response) === 501
          ? this.postLogin(server, LOGIN_V1_PATH)
          : Promise.resolve(response));
        this.ensureOpen();
        const status = toStatus(loginResponse);
        if (status === 401 || status === 403) {
          throw new NacosAuthError(`login rejected with HTTP ${status}`, {
            resultCode: status,
            errorCode: status,
          });
        }
        if (status >= 400) {
          throw new NacosServerError(`login failed with HTTP ${status}`, {
            resultCode: status,
            errorCode: status,
          });
        }
        const token = this.readLoginResponse(loginResponse);
        return token ? { server, token } : { server };
      } catch (error) {
        if (this.closed) {
          throw this.closedError();
        }
        if (error instanceof NacosAuthError) {
          throw error;
        }
        lastError = error;
      }
    }
    if (lastError instanceof NacosServerError) {
      throw lastError;
    }
    throw new NacosConnectionError('No server reachable for token refresh', { cause: lastError });
  }

  private emitAuthError(error: unknown): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('[NacosRuntimeAuth] %s', this.redact(message));
    }
  }

  private async resolveCredentials(): Promise<void> {
    const common = this.common;
    const hasLegacyCredentials = !!(common.accessKey || common.secretKey);

    const base: AliyunCredentials = {
      accessKeyId: firstNotEmpty([
        common.accessKey,
        common.accessKeyId,
        common.alibabaCloudAccessKeyId,
        process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
      ]),
      accessKeySecret: firstNotEmpty([
        common.secretKey,
        common.accessKeySecret,
        common.alibabaCloudAccessKeySecret,
        process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
      ]),
      securityToken: firstNotEmpty([
        common.securityToken,
        common.alibabaCloudSecurityToken,
        hasLegacyCredentials ? undefined : process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
      ]),
      signatureRegionId: firstNotEmpty([
        common.signatureRegionId,
        hasLegacyCredentials ? undefined : process.env.ALIBABA_CLOUD_SIGNATURE_REGION_ID,
      ]),
    };
    const dynamic = await this.resolveDynamicCredentials(base);
    this.ensureOpen();
    this.credentials = dynamic || base;
    this.credentialsExpirationTime = parseExpirationTime(this.credentials.expiration);
  }

  /** Inline credentials are configured only when they are not an empty string. */
  private hasInlineSecurityCredentials(): boolean {
    return this.common.securityCredentials !== undefined && this.common.securityCredentials !== '';
  }

  /** Whether any configured source can rotate credentials after startup. */
  private hasDynamicCredentialSource(): boolean {
    const common = this.common;
    const hasLegacyCredentials = !!(common.accessKey || common.secretKey);
    return !!(
      firstNotEmpty([common.aliyunCredentialsProvider, common.alibabaCloudCredentialsProvider]) ||
      this.hasInlineSecurityCredentials() ||
      firstNotEmpty([
        common.alibabaCloudCredentialsUri,
        hasLegacyCredentials ? undefined : process.env.ALIBABA_CLOUD_CREDENTIALS_URI,
      ]) ||
      common.ramRoleName ||
      common.securityCredentialsUrl
    );
  }

  private async resolveDynamicCredentials(
    base: AliyunCredentials,
  ): Promise<AliyunCredentials | null> {
    const common = this.common;
    const provider = firstNotEmpty([
      common.aliyunCredentialsProvider,
      common.alibabaCloudCredentialsProvider,
    ]);
    if (provider) {
      const credentials = requireDynamicCredentials(
        normalizeCredentials(await resolveProvider(provider, common)),
      );
      return mergeCredentials(base, credentials);
    }

    if (this.hasInlineSecurityCredentials()) {
      return mergeCredentials(
        base,
        requireDynamicCredentials(normalizeCredentials(common.securityCredentials)),
      );
    }

    const hasLegacyCredentials = !!(common.accessKey || common.secretKey);
    const credentialsUri = firstNotEmpty([
      common.alibabaCloudCredentialsUri,
      hasLegacyCredentials ? undefined : process.env.ALIBABA_CLOUD_CREDENTIALS_URI,
    ]);
    if (credentialsUri) {
      return mergeCredentials(base, await this.fetchCredentials(String(credentialsUri)));
    }

    const ramRoleName = common.ramRoleName;
    const credentialsUrl = firstNotEmpty([
      common.securityCredentialsUrl,
      ramRoleName ? RAM_SECURITY_CREDENTIALS_URL + ramRoleName : undefined,
    ]);
    if (credentialsUrl) {
      return mergeCredentials(base, await this.fetchCredentials(String(credentialsUrl)));
    }
    return null;
  }

  private async fetchCredentials(url: string): Promise<AliyunCredentials> {
    if (this.common.cacheSecurityCredentials) {
      const cached = this.credentialsUrlCache.get(url);
      if (
        cached &&
        (cached.expirationTime === undefined ||
          cached.expirationTime - this.now() > this.credentialsRefreshBeforeExpiryMs)
      ) {
        return cached.credentials;
      }
    }
    const response = await this.request(url, {
      method: 'GET',
      headers: {},
      timeout: this.common.requestTimeout,
      dataType: 'text',
    });
    const status = toStatus(response);
    if (status !== 200) {
      throw new NacosConnectionError(`RAM credentials endpoint answered with HTTP ${status}`);
    }
    const credentials = requireDynamicCredentials(normalizeCredentials(response.data));
    if (this.common.cacheSecurityCredentials) {
      this.credentialsUrlCache.set(url, {
        credentials,
        expirationTime: parseExpirationTime(credentials.expiration),
      });
    }
    return credentials;
  }

  private signConfigRequest(body: any): Record<string, string> {
    const credentials = this.credentials;
    if (!credentials.accessKeyId || !credentials.accessKeySecret) {
      return {};
    }
    const tenant = body ? body.tenant : undefined;
    const group = body ? body.group : undefined;
    const resource = getConfigResource(tenant, group);
    const timestamp = String(this.now());
    const signingKey = this.signingKey(credentials);
    const headers: Record<string, string> = {
      'Spas-AccessKey': credentials.accessKeyId,
      Timestamp: timestamp,
      'Spas-Signature': hmacSha1(resource ? `${resource}+${timestamp}` : timestamp, signingKey),
    };
    if (credentials.securityToken) {
      headers['Spas-SecurityToken'] = credentials.securityToken;
    }
    if (credentials.signatureRegionId) {
      headers.signatureVersion = V4_SIGNATURE_VERSION;
    }
    return headers;
  }

  private signNamingRequest(body: any): Record<string, string> {
    const credentials = this.credentials;
    if (!credentials.accessKeyId || !credentials.accessKeySecret) {
      return {};
    }
    const timestamp = String(this.now());
    const serviceName = body && body.serviceName ? String(body.serviceName) : '';
    const groupedName =
      serviceName && !serviceName.includes('@@')
        ? `${body.groupName || DEFAULT_GROUP}@@${serviceName}`
        : serviceName;
    const signData = groupedName ? `${timestamp}@@${groupedName}` : timestamp;
    const headers: Record<string, string> = {
      ak: credentials.accessKeyId,
      signature: hmacSha1(signData, this.signingKey(credentials)),
      data: signData,
    };
    if (credentials.securityToken) {
      headers['Spas-SecurityToken'] = credentials.securityToken;
    }
    if (credentials.signatureRegionId) {
      headers.signatureVersion = V4_SIGNATURE_VERSION;
    }
    return headers;
  }

  private signingKey(credentials: AliyunCredentials): string {
    return credentials.signatureRegionId
      ? calculateV4SigningKey(
          credentials.accessKeySecret || '',
          credentials.signatureRegionId,
          formatUtcDate(this.now()),
        )
      : credentials.accessKeySecret || '';
  }

  private redact(message: string): string {
    let result = message;
    const secrets = [
      this.common.password,
      this.common.secretKey,
      this.common.accessKeySecret,
      this.common.alibabaCloudAccessKeySecret,
      this.common.securityToken,
      this.common.alibabaCloudSecurityToken,
      this.token,
      this.credentials.accessKeyId,
      this.credentials.accessKeySecret,
      this.credentials.securityToken,
    ]
      .filter((secret): secret is string => typeof secret === 'string' && secret.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const secret of secrets) {
      result = result.split(secret).join('***');
    }
    return result;
  }
}

function getConfigResource(tenant: unknown, group: unknown): string {
  const tenantText = typeof tenant === 'string' ? tenant : '';
  const groupText = typeof group === 'string' ? group : '';
  if (!tenantText) {
    return groupText;
  }
  return groupText ? `${tenantText}+${groupText}` : tenantText;
}

function formatUtcDate(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getUTCFullYear();
  const month = ('0' + (date.getUTCMonth() + 1)).slice(-2);
  const day = ('0' + date.getUTCDate()).slice(-2);
  return `${year}${month}${day}`;
}

async function resolveProvider(provider: any, common: NormalizedCommonOptions): Promise<any> {
  if (typeof provider === 'function') {
    return provider(common);
  }
  if (typeof provider.getCredentials === 'function') {
    return provider.getCredentials();
  }
  if (typeof provider.getCredential === 'function') {
    return provider.getCredential();
  }
  return provider;
}

function normalizeCredentials(data: any): AliyunCredentials {
  let value = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (_error) {
      return {};
    }
  }
  if (!value || typeof value !== 'object') {
    return {};
  }
  return {
    accessKeyId: firstNotEmpty([value.AccessKeyId, value.accessKeyId, value.accessKey]),
    accessKeySecret: firstNotEmpty([value.AccessKeySecret, value.accessKeySecret, value.secretKey]),
    securityToken: firstNotEmpty([value.SecurityToken, value.securityToken]),
    signatureRegionId: firstNotEmpty([value.signatureRegionId]),
    expiration: firstNotEmpty([value.Expiration, value.expiration]),
  };
}

function parseExpirationTime(value: string | Date | undefined): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/**
 * A dynamic source with an unreadable or incomplete body must not replace the
 * last usable key pair. The message intentionally excludes the response body.
 */
function requireDynamicCredentials(credentials: AliyunCredentials): AliyunCredentials {
  if (!credentials.accessKeyId || !credentials.accessKeySecret) {
    throw new NacosServerError('credential source returned incomplete credentials');
  }
  return credentials;
}

function mergeCredentials(base: AliyunCredentials, extra: AliyunCredentials): AliyunCredentials {
  return {
    accessKeyId: firstNotEmpty([extra.accessKeyId, base.accessKeyId]),
    accessKeySecret: firstNotEmpty([extra.accessKeySecret, base.accessKeySecret]),
    securityToken: firstNotEmpty([extra.securityToken, base.securityToken]),
    signatureRegionId: firstNotEmpty([extra.signatureRegionId, base.signatureRegionId]),
    expiration: firstNotEmpty([extra.expiration, base.expiration]),
  };
}
