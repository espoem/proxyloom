# Rotator runbook

How to build, run, and test `@proxyloom/rotator` locally and against Valkey. Commands naming `podman` work unchanged with `docker`.

> **Limit scope (G-30).** Over HTTPS one CONNECT tunnel carries several requests, so the rotator's per-host limit counts tunnels, not requests (G-30); the crawler's own per-host pacing is the layer that enforces the rate. Treat the rotator limit as a per-connection floor, not a per-request guarantee. The rotator also retries a 429 by itself (`ROTATOR_BACKOFF_MAX_ATTEMPTS`), so set it to 0 for live runs.

## 1. Build and unit / seam checks

```sh
export MISE_EXEC_AUTO_INSTALL=0
mise exec -- pnpm nx run-many -t lint typecheck test build -p rotator
```

The `test` target runs unit tests (backoff, circuit breaker, upstream pool, config, OTel metrics, `parseRetryAfter`, and the in-memory `RateLimitStore` contract) plus the HTTP/`CONNECT` forward proxy seam tests against local Node upstream proxies and targets.

## 2. Run the forward proxy locally

Start the proxy in direct mode (empty upstream pool) with per-host GCRA limits:

```sh
export MISE_EXEC_AUTO_INSTALL=0
ROTATOR_PORT=8080 \
ROTATOR_RATE="nrpzs.uzis.cz=1/s,ema.europa.eu=2/s:burst=3" \
ROTATOR_DEFAULT_RATE="5/s" \
OTEL_TRACES_EXPORTER=none \
OTEL_METRICS_EXPORTER=none \
OTEL_LOGS_EXPORTER=none \
mise exec -- pnpm --filter @proxyloom/rotator run start
```

With a local upstream proxy pool (for example tinyproxy containers on ports `8881` and `8882`) and optional Valkey shared rate limiting:

```sh
ROTATOR_PORT=8080 \
ROTATOR_UPSTREAMS="http://127.0.0.1:8881,http://127.0.0.1:8882" \
ROTATOR_ALLOW_DIRECT=false \
ROTATOR_RATE="nrpzs.uzis.cz=1/s" \
ROTATOR_VALKEY_URL="valkey://127.0.0.1:6379" \
mise exec -- pnpm --filter @proxyloom/rotator run start
```

Verify health (returns sanitized upstream snapshots with no credentials) and proxy forwarding:

```sh
curl -s http://127.0.0.1:8080/healthz
curl -x http://127.0.0.1:8080 https://example.com/ -I
```

### Security defaults: bind address and destination policy

- **Loopback bind by default (`ROTATOR_HOST=127.0.0.1`):** the rotator provides no proxy authentication and exposes `/healthz` without authentication. Keep `ROTATOR_HOST` on `127.0.0.1` (the default) whenever the proxy runs inside the same host or Actor container. Only change `ROTATOR_HOST` (for example to a private VPC interface) when network policy or a firewall restricts access to trusted callers.
- **Destination policy (`ROTATOR_ALLOW_PRIVATE_TARGETS=false`):** by default, the rotator refuses both HTTP and `CONNECT` requests targeting loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`), link-local (`169.254.0.0/16` including cloud metadata `169.254.169.254`, `fe80::/10`, `::ffff:169.254.0.0/112`), and unspecified addresses (`0.0.0.0/8`, `::`, `::ffff:0.0.0.0/104`) with `403 Forbidden` and an RFC 9457 `application/problem+json` body. Set `ROTATOR_ALLOW_PRIVATE_TARGETS=true` only in local development or automated tests that point at loopback targets.
- **Resolved addresses are checked, and the checked address is used:** the rotator resolves a target name once (`dns.lookup` with `all: true`), refuses the request when any returned address is blocked, and connects to the checked address, not the name, so DNS rebinding cannot swap it. `Host` and TLS SNI keep the name. Through an upstream proxy, the policy runs on the literal or resolved target before the request or `CONNECT` is sent, and the upstream receives the checked IP address (`CONNECT <ip>:<port>`, IPv6 in brackets; absolute-form URL with the IP host and the original `Host` header), never the name, so the upstream cannot resolve the name a second time. TLS still carries the client's SNI. With `ROTATOR_ALLOW_PRIVATE_TARGETS=true` no check runs and the name is passed through. The blocked ranges also cover IPv6 transition forms (IPv4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96` and local-use NAT64 `64:ff9b:1::/48` (RFC 8215), and 6to4 `2002::/16` with the embedded IPv4 decoded, site-local `fec0::/10`, unique-local `fc00::/7`) and the names `ip6-localhost` and `ip6-loopback`.
- **Per-host rates cover all ports:** `ROTATOR_RATE=example.com=1/s` limits `example.com` across every port, and an entry with a port (`example.com:8443=1/s`) is rejected at startup. The port stays only in the `server.port` metric attribute.
- **Shutdown:** `close()` destroys open `CONNECT` tunnels, so a stop does not wait on idle tunnels.
- **Plain-HTTP `407`:** through an upstream, a `407` that carries `Proxy-Authenticate` is the upstream's own and counts as an upstream failure with failover. A `407` without that header, and any `407` in direct mode, is the target's response and is passed through. A reply from the target proves the upstream works, so it also closes a half-open breaker.
- **Credentials of the upstream:** the rotator sends the upstream's `Proxy-Authorization` on the absolute-form request it relays to an `http:` upstream. That is the RFC 9110 mechanism for an HTTP proxy, and undici's `ProxyAgent` does the same. Upstreams are operator-configured and trusted; do not configure an upstream that forwards hop-by-hop headers to targets.
- **Userinfo in the target URL:** `http://user:pass@host/` is relayed without the `user:pass@` part, so client credentials never reach the upstream's request line or logs.
- **Backpressure:** a slow client slows the target download; the rotator does not buffer the body beyond the stream's high-water mark.
- **Configuration errors never echo secrets:** `ROTATOR_RATE` errors give the entry index and `ROTATOR_DEFAULT_RATE` errors name the variable, never the value. An invalid `ROTATOR_UPSTREAMS` entry is reported as `Invalid upstream URL at ROTATOR_UPSTREAMS index N`, and invalid `ROTATOR_VALKEY_URL` values name only the variable. Environment values are validated with `zod/mini` schemas.
- **Redacted warning logs:** caught upstream, `CONNECT`, and response-body stream errors are emitted as structured JSON `warn` lines on `stderr` with URL credentials redacted (everything between `://` and the last `@` of a token, so passwords containing `/ ? # @ : + =` or percent-escapes cannot leak). `CONNECT` targets are logged as `host:port`, never as the raw request target.

### Environment variables

| Variable                            | Default     | Purpose                                                                         |
| ----------------------------------- | ----------- | ------------------------------------------------------------------------------- |
| `ROTATOR_HOST`                      | `127.0.0.1` | Bind address (loopback by default; keep non-public unless firewalled)           |
| `ROTATOR_PORT`                      | `8080`      | Listening port (`0` for ephemeral port)                                         |
| `ROTATOR_UPSTREAMS`                 | empty       | Comma-separated `http://` or `https://` upstream proxy URLs                     |
| `ROTATOR_ALLOW_DIRECT`              | `true`      | Allow direct egress when the upstream pool is empty                             |
| `ROTATOR_ALLOW_PRIVATE_TARGETS`     | `false`     | Allow loopback, link-local (metadata), and unspecified targets (for tests only) |
| `ROTATOR_RATE`                      | empty       | Per-host limits (`host=rate/unit[:burst=N]`, units `s`, `m`, `h`)               |
| `ROTATOR_DEFAULT_RATE`              | `5/s`       | Fallback GCRA rate for unlisted hosts                                           |
| `ROTATOR_DEFAULT_BURST`             | `1`         | Fallback GCRA burst capacity                                                    |
| `ROTATOR_RATE_LIMIT_MODE`           | `wait`      | `wait` (pace up to `ROTATOR_MAX_WAIT_MS`) or `reject` (`429` immediately)       |
| `ROTATOR_MAX_WAIT_MS`               | `30000`     | Maximum wait duration before rejecting with `429`                               |
| `ROTATOR_VALKEY_URL`                | unset       | Optional Valkey URL (`valkey://`, `valkeys://`, `redis://`, `rediss://`)        |
| `ROTATOR_BREAKER_FAILURE_THRESHOLD` | `5`         | Consecutive upstream failures to open a breaker                                 |
| `ROTATOR_BREAKER_COOLDOWN_MS`       | `30000`     | Cool-down before half-open probe                                                |
| `ROTATOR_BACKOFF_BASE_MS`           | `500`       | Base delay for full-jitter exponential backoff                                  |
| `ROTATOR_BACKOFF_MAX_MS`            | `30000`     | Upper cap for `Retry-After` and exponential backoff                             |
| `ROTATOR_BACKOFF_MAX_ATTEMPTS`      | `3`         | Maximum retry attempts on `429`/`503`                                           |
| `ROTATOR_REQUEST_TIMEOUT_MS`        | `30000`     | Upstream connect, header, and body timeout                                      |
| `APIFY_PROXY_HOSTNAME`              | unset       | Apify in-platform proxy host (used when `ROTATOR_UPSTREAMS` is unset)           |
| `APIFY_PROXY_PORT`                  | `8000`      | Apify in-platform proxy port                                                    |
| `APIFY_PROXY_USERNAME`              | `auto`      | Apify proxy username / group selector                                           |
| `APIFY_PROXY_PASSWORD`              | unset       | Apify proxy password (never logged or exposed in metrics or `/healthz`)         |

## 3. Run the Valkey integration tests

The `rotator:integration` target runs the shared `RateLimitStore` contract suite and a multi-replica concurrency test against `docker.io/valkey/valkey:9.2.1-alpine` via `@testcontainers/valkey`.

### On macOS with Podman

```sh
export MISE_EXEC_AUTO_INSTALL=0
export DOCKER_HOST="unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')"
export TESTCONTAINERS_RYUK_DISABLED=true
mise exec -- pnpm nx run rotator:integration
```

`TESTCONTAINERS_RYUK_DISABLED=true` is needed on rootless Podman machines when the Testcontainers Ryuk reaper fails to start (`Log stream ended and message "/.*Started.*/" was not received`). The integration suite stops its Valkey container explicitly in `afterAll`.

### On Linux or CI with Docker

```sh
export MISE_EXEC_AUTO_INSTALL=0
mise exec -- pnpm nx run rotator:integration
```
