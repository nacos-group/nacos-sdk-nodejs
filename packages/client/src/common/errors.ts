/**
 * Stable SDK error codes.
 */
export const NacosErrorCode = {
  UNKNOWN: 'NACOS_UNKNOWN',
  CONNECTION_UNAVAILABLE: 'NACOS_CONNECTION_UNAVAILABLE',
  CONNECTION_LOST: 'NACOS_CONNECTION_LOST',
  REQUEST_TIMEOUT: 'NACOS_REQUEST_TIMEOUT',
  SERVER_ERROR: 'NACOS_SERVER_ERROR',
  AUTH_ERROR: 'NACOS_AUTH_ERROR',
  VALIDATION_ERROR: 'NACOS_VALIDATION_ERROR',
  UNSUPPORTED: 'NACOS_UNSUPPORTED',
  LISTENER_BLOCKED: 'NACOS_LISTENER_BLOCKED',
  ENCRYPTION_ERROR: 'NACOS_ENCRYPTION_ERROR',
} as const;

export type NacosErrorCodeValue = (typeof NacosErrorCode)[keyof typeof NacosErrorCode];

export interface NacosErrorOptions {
  code?: string;
  cause?: unknown;
}

/**
 * Base class for every error the SDK surfaces.
 */
export class NacosError extends Error {
  code: string;
  cause?: unknown;

  constructor(message: string, options: NacosErrorOptions = {}) {
    super(message);
    this.name = new.target.name;
    this.code = options.code || NacosErrorCode.UNKNOWN;
    this.cause = options.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * The request was not sent because no connection was available.
 */
export class NacosConnectionError extends NacosError {
  constructor(message: string, options: NacosErrorOptions = {}) {
    super(message, { ...options, code: options.code || NacosErrorCode.CONNECTION_UNAVAILABLE });
  }
}

/**
 * The result of a sent request is unknown.
 */
export class NacosTimeoutError extends NacosError {
  constructor(message: string, options: NacosErrorOptions = {}) {
    super(message, { ...options, code: options.code || NacosErrorCode.REQUEST_TIMEOUT });
  }
}

export interface NacosServerErrorOptions extends NacosErrorOptions {
  resultCode?: number;
  errorCode?: number;
}

/**
 * The server refused the request.
 */
export class NacosServerError extends NacosError {
  resultCode?: number;
  errorCode?: number;

  constructor(message: string, options: NacosServerErrorOptions = {}) {
    super(message, { ...options, code: options.code || NacosErrorCode.SERVER_ERROR });
    this.resultCode = options.resultCode;
    this.errorCode = options.errorCode;
  }
}

/**
 * The login endpoint answered without a usable token payload. Startup must fail,
 * while a running refresh keeps the previous token and retries.
 *
 * Internal to the runtime; not re-exported from the package entry point.
 */
export class NacosLoginResponseError extends NacosServerError {}

/**
 * The server rejected the credentials or the identity has no permission.
 */
export class NacosAuthError extends NacosServerError {
  constructor(message: string, options: NacosServerErrorOptions = {}) {
    super(message, { ...options, code: options.code || NacosErrorCode.AUTH_ERROR });
  }
}

/**
 * Local argument validation failed before any request was sent.
 */
export class NacosValidationError extends NacosError {
  constructor(message: string, options: NacosErrorOptions = {}) {
    super(message, { ...options, code: options.code || NacosErrorCode.VALIDATION_ERROR });
  }
}

/**
 * The API or feature is unavailable on this transport or server.
 */
export class NacosUnsupportedError extends NacosError {
  constructor(message: string, options: NacosErrorOptions = {}) {
    super(message, { ...options, code: options.code || NacosErrorCode.UNSUPPORTED });
  }
}
