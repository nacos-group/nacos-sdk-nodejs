import { ServerAddress } from '../common/interface';

/**
 * Parse a server address string into host and port.
 * Supports formats: "host:port", "host", "http://host:port", "https://host:port",
 * bracketed IPv6 "[::1]", "[::1]:8848", and unbracketed IPv6 "::1"
 */
export function parseServerAddress(addr: string, defaultPort = 8848): ServerAddress {
  let cleaned = addr.trim();

  if (cleaned.startsWith('http://')) {
    cleaned = cleaned.slice(7);
  } else if (cleaned.startsWith('https://')) {
    cleaned = cleaned.slice(8);
  }

  const slashIndex = cleaned.indexOf('/');
  if (slashIndex !== -1) {
    cleaned = cleaned.slice(0, slashIndex);
  }

  if (cleaned.startsWith('[')) {
    const closingIndex = cleaned.indexOf(']');
    if (closingIndex !== -1) {
      const host = cleaned.slice(0, closingIndex + 1);
      const remainder = cleaned.slice(closingIndex + 1);
      if (remainder === '') {
        return { host, port: defaultPort };
      }
      if (remainder.startsWith(':')) {
        const port = parseInt(remainder.slice(1), 10);
        if (!isNaN(port)) {
          return { host, port };
        }
      }
    }
  } else if (cleaned.indexOf(':') !== cleaned.lastIndexOf(':')) {
    return { host: `[${cleaned}]`, port: defaultPort };
  }

  const colonIndex = cleaned.lastIndexOf(':');
  if (colonIndex !== -1) {
    const host = cleaned.slice(0, colonIndex);
    const port = parseInt(cleaned.slice(colonIndex + 1), 10);
    if (!isNaN(port)) {
      return { host, port };
    }
  }

  return { host: cleaned, port: defaultPort };
}
