# Test-only TLS material

These certificates are fixtures for `test/integration/grpc/tls.test.ts`. They are
not used by the SDK at runtime, do not represent a real identity, and must not be
trusted anywhere.

| File                                             | Purpose                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------- |
| `ca.pem`, `ca.key`                               | Test CA trusted by the client and the mTLS server.                           |
| `server.pem`, `server.key`                       | Server certificate for `localhost` and `127.0.0.1`.                          |
| `server-wrong-host.pem`, `server-wrong-host.key` | Server certificate for `wrong.example`, used for the hostname-mismatch case. |
| `client.pem`, `client.key`                       | Client certificate signed by `ca.pem`, used for the valid mTLS case.         |
| `wrong-ca.pem`, `wrong-ca.key`                   | A second, unrelated CA.                                                      |
| `wrong-client.pem`, `wrong-client.key`           | Client certificate signed by `wrong-ca.pem`, rejected by the mTLS server.    |

The fixtures expire in 2036. Regenerate them with `openssl req` / `openssl x509`
when they expire; keep the same subject alternative names and extended key usages.
