import { NacosValidationError } from './errors';

export interface NacosLogger {
  debug?(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface TlsOptions {
  ca?: string | Buffer;
  cert?: string | Buffer;
  key?: string | Buffer;
}

/**
 * Options shared by the Config and Naming clients.
 */
export interface CommonClientOptions {
  serverAddr?: string | string[];
  endpoint?: string;
  contextPath?: string;
  namespace?: string;
  username?: string;
  password?: string;
  accessKey?: string;
  secretKey?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  securityToken?: string;
  alibabaCloudAccessKeyId?: string;
  alibabaCloudAccessKeySecret?: string;
  alibabaCloudSecurityToken?: string;
  alibabaCloudCredentialsUri?: string;
  securityCredentials?: unknown;
  securityCredentialsUrl?: string;
  aliyunCredentialsProvider?: unknown;
  alibabaCloudCredentialsProvider?: unknown;
  ramRoleName?: string;
  /** Java-style alias for securityCredentials */
  'security.credentials'?: unknown;
  /** Java-style alias for securityCredentialsUrl */
  'security.credentials.url'?: string;
  /** Java-style alias for ramRoleName */
  'ram.role.name'?: string;
  /** Whether to cache fetched security credentials (default: true) */
  cacheSecurityCredentials?: boolean | 'true' | 'false';
  /** Refresh-ahead window for fetched security credentials (default: 180000) */
  timeToRefreshInMillisecond?: number | string;
  /** Java-style alias for cacheSecurityCredentials */
  'cache.security.credentials'?: boolean | 'true' | 'false';
  /** Java-style alias for timeToRefreshInMillisecond */
  'time.to.refresh.in.millisecond'?: number | string;
  signatureRegionId?: string;
  ssl?: boolean;
  tls?: TlsOptions;
  grpcPortOffset?: number;
  requestTimeout?: number;
  transport?: 'grpc' | 'http';
  cluster?: unknown;
  logger?: NacosLogger;
  /** @deprecated use serverAddr */
  serverList?: string | string[];
  /** @deprecated use endpoint */
  nameServerAddr?: string;
  /** @deprecated use accessKey */
  ak?: string;
  /** @deprecated use secretKey */
  sk?: string;
}

export interface NormalizedCommonOptions {
  mode: 'endpoint' | 'serverAddr';
  servers: string[];
  endpoint?: string;
  contextPath: string;
  namespace: string;
  username?: string;
  password?: string;
  accessKey?: string;
  secretKey?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  securityToken?: string;
  alibabaCloudAccessKeyId?: string;
  alibabaCloudAccessKeySecret?: string;
  alibabaCloudSecurityToken?: string;
  alibabaCloudCredentialsUri?: string;
  securityCredentials?: unknown;
  securityCredentialsUrl?: string;
  aliyunCredentialsProvider?: unknown;
  alibabaCloudCredentialsProvider?: unknown;
  ramRoleName?: string;
  cacheSecurityCredentials: boolean;
  timeToRefreshInMillisecond: number;
  signatureRegionId?: string;
  ssl: boolean;
  tls?: TlsOptions;
  grpcPortOffset: number;
  requestTimeout: number;
  transport: 'grpc' | 'http';
  cluster?: unknown;
  warnings: string[];
}

function normalizeServerList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list
    .flatMap((item) => item.split(/[,;]/))
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeContextPath(value: string | undefined): string {
  const trimmed = (value || 'nacos').replace(/^\/+|\/+$/g, '');
  return trimmed || 'nacos';
}

/** Canonical names win over the Java-style aliases, matching the HTTP clients. */
function firstNotEmpty(values: unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

function assertFiniteNumber(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new NacosValidationError(`options.${name} must be a finite number`);
  }
}

/**
 * Normalizes the common options without reading environment variables.
 * Deprecated aliases map to the new names and add one warning each.
 */
export function normalizeCommonOptions(
  options: CommonClientOptions,
  defaults: { transport?: 'grpc' | 'http' } = {},
): NormalizedCommonOptions {
  const warnings: string[] = [];

  const serverAddr = options.serverAddr ?? options.serverList;
  if (options.serverList !== undefined) {
    warnings.push('deprecated option "serverList": use "serverAddr"');
  }

  const endpoint = options.endpoint ?? options.nameServerAddr;
  if (options.nameServerAddr !== undefined) {
    warnings.push('deprecated option "nameServerAddr": use "endpoint"');
  }

  const accessKey = options.accessKey ?? options.ak;
  if (options.ak !== undefined) {
    warnings.push('deprecated option "ak": use "accessKey"');
  }

  const secretKey = options.secretKey ?? options.sk;
  if (options.sk !== undefined) {
    warnings.push('deprecated option "sk": use "secretKey"');
  }

  const transport = options.transport ?? defaults.transport ?? 'grpc';
  if (transport !== 'grpc' && transport !== 'http') {
    throw new NacosValidationError(
      `options.transport must be "grpc" or "http", got "${String(transport)}"`,
    );
  }

  const servers = endpoint ? [] : normalizeServerList(serverAddr);
  if (!endpoint && servers.length === 0) {
    throw new NacosValidationError('options.endpoint or options.serverAddr is required');
  }

  const requestTimeout = options.requestTimeout ?? (transport === 'http' ? 5000 : 3000);
  assertFiniteNumber('requestTimeout', requestTimeout);

  const grpcPortOffset = options.grpcPortOffset ?? 1000;
  assertFiniteNumber('grpcPortOffset', grpcPortOffset);

  const ramRoleName = firstNotEmpty([options.ramRoleName, options['ram.role.name']]) as
    string | undefined;
  const cacheSecurityCredentials = firstNotEmpty([
    options.cacheSecurityCredentials,
    options['cache.security.credentials'],
  ]);
  const timeToRefreshInMillisecond =
    Number(
      firstNotEmpty([
        options.timeToRefreshInMillisecond,
        options['time.to.refresh.in.millisecond'],
      ]),
    ) || 180000;

  return {
    mode: endpoint ? 'endpoint' : 'serverAddr',
    servers,
    endpoint,
    contextPath: normalizeContextPath(options.contextPath),
    namespace: options.namespace ?? 'public',
    username: options.username,
    password: options.password,
    accessKey,
    secretKey,
    accessKeyId: options.accessKeyId,
    accessKeySecret: options.accessKeySecret,
    securityToken: options.securityToken,
    alibabaCloudAccessKeyId: options.alibabaCloudAccessKeyId,
    alibabaCloudAccessKeySecret: options.alibabaCloudAccessKeySecret,
    alibabaCloudSecurityToken: options.alibabaCloudSecurityToken,
    alibabaCloudCredentialsUri: options.alibabaCloudCredentialsUri,
    securityCredentials: firstNotEmpty([
      options.securityCredentials,
      options['security.credentials'],
    ]),
    securityCredentialsUrl: firstNotEmpty([
      options.securityCredentialsUrl,
      options['security.credentials.url'],
    ]) as string | undefined,
    aliyunCredentialsProvider: options.aliyunCredentialsProvider,
    alibabaCloudCredentialsProvider: options.alibabaCloudCredentialsProvider,
    ramRoleName,
    cacheSecurityCredentials:
      cacheSecurityCredentials !== false && cacheSecurityCredentials !== 'false',
    timeToRefreshInMillisecond,
    signatureRegionId: options.signatureRegionId,
    ssl: options.ssl ?? false,
    tls: options.tls,
    grpcPortOffset,
    requestTimeout,
    transport,
    cluster: options.cluster,
    warnings,
  };
}
