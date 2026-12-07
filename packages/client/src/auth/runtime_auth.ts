import * as urllib from 'urllib';
import { parseServerAddress } from '../address';
import { NacosAuthError } from '../common/errors';
import { NacosLogger, NormalizedCommonOptions } from '../common/options';

/**
 * The runtime authentication seam. The runtime owns credentials; domain code never
 * handles tokens or signatures. PR2 keeps the 2.x v1 login behavior; the v3 path,
 * token refresh and AK/SK signing follow in PR3.
 */
export interface RuntimeAuth {
  login(server: string): Promise<Record<string, string>>;
}

export interface RuntimeAuthRequestOptions {
  method: 'POST';
  data: string;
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

export interface NacosRuntimeAuthOptions {
  common: NormalizedCommonOptions;
  logger: NacosLogger;
  request?: RuntimeAuthRequest;
}

const defaultRequest: RuntimeAuthRequest = async (url, options) =>
  (await urllib.request(url, options)) as RuntimeAuthResponse;

/**
 * Logs in with `username`/`password` over `<contextPath>/v1/auth/login`.
 * Returns the gRPC metadata headers to send, or an empty map when the server has
 * authentication turned off. Network failures keep the legacy lenient behavior:
 * the connection continues without a token.
 */
export class NacosRuntimeAuth implements RuntimeAuth {
  private readonly common: NormalizedCommonOptions;
  private readonly logger: NacosLogger;
  private readonly request: RuntimeAuthRequest;

  constructor(options: NacosRuntimeAuthOptions) {
    this.common = options.common;
    this.logger = options.logger;
    this.request = options.request || defaultRequest;
  }

  async login(server: string): Promise<Record<string, string>> {
    const { username, password } = this.common;
    if (!username || !password) {
      return {};
    }

    const { host, port } = parseServerAddress(server);
    const tls = this.common.tls;
    const useTls = this.common.ssl || !!tls;
    const protocol = useTls ? 'https' : 'http';
    const url = `${protocol}://${host}:${port}/${this.common.contextPath}/v1/auth/login`;
    const data = `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

    let response: RuntimeAuthResponse;
    try {
      response = await this.request(url, {
        method: 'POST',
        data,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: this.common.requestTimeout,
        dataType: 'text',
        ...(tls ? { ca: tls.ca, cert: tls.cert, key: tls.key } : {}),
      });
    } catch (error) {
      this.logger.warn(
        '[NacosRuntimeAuth] login request failed: %s',
        this.redact(error instanceof Error ? error.message : String(error)),
      );
      return {};
    }

    const status = response.status ?? response.statusCode ?? 0;
    if (status === 401 || status === 403) {
      throw new NacosAuthError(`login rejected with HTTP ${status}`, {
        resultCode: status,
        errorCode: status,
      });
    }

    if (typeof response.data !== 'string' || response.data.length === 0) {
      return {};
    }

    try {
      const json = JSON.parse(response.data) as { accessToken?: unknown };
      if (typeof json.accessToken !== 'string' || json.accessToken.length === 0) {
        return {};
      }
      return { accessToken: json.accessToken };
    } catch (_error) {
      // Never log the response body: it may contain a token.
      this.logger.warn('[NacosRuntimeAuth] login response is not valid JSON');
      return {};
    }
  }

  private redact(message: string): string {
    const password = this.common.password;
    return password ? message.split(password).join('***') : message;
  }
}
