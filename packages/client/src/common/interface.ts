/**
 * Parsed server address with host and port.
 */
export interface ServerAddress {
  host: string;
  port: number;
}

/**
 * Authentication options for Nacos server connections.
 */
export interface AuthOptions {
  accessKey?: string;
  secretKey?: string;
  username?: string;
  password?: string;
}
