# 4. Rotator placement in the Actor

- Status: accepted
- Date: 2026-11-29

## Context

[ADR 3](0003-rotator-rate-limiting-breaker-and-placement.md) put the rotator inside the Apify Actor container, because Apify Proxy on the Free plan accepts connections only from inside the Apify platform ([docs.apify.com/proxy](https://docs.apify.com/proxy)); a client outside the platform needs a paid plan, and `proxy.apify.com` counts as external. Ticket 09 builds the Actor and has to settle how it starts the rotator: inside its own process, or as a separate service (a compose service locally) that the Actor connects to.

## Decision

- **The Actor starts the rotator in its own process, on every target.** `apps/actor` calls `createRotatorProxyServer` from `@proxyloom/rotator` on `127.0.0.1` with an ephemeral port (`ROTATOR_PORT` is forced to `0`) and gives Crawlee that one URL as its only proxy. The in-memory `RateLimitStore` is the default; `ROTATOR_VALKEY_URL` switches to Valkey for several replicas. The rotator is stopped in a `finally` block, so a crash, an input error and `SIGTERM` all release the port.
- **Upstream pool from the environment, never from input.**
  - On the platform the rotator reads `APIFY_PROXY_HOSTNAME`, `APIFY_PROXY_PORT` (default `8000`) and `APIFY_PROXY_PASSWORD`, which Apify sets inside an Actor run. `APIFY_PROXY_USERNAME` defaults to `auto`. The password goes into the upstream URL userinfo and stays inside the rotator. Logs carry only the sanitized `scheme://host:port` (`formatSafeConfigSummary`), errors go through `formatSafeError`, and the Actor input schema has no credential field.
  - Locally `ROTATOR_UPSTREAMS` lists the tinyproxy pool (`http://127.0.0.1:8881,http://127.0.0.1:8882` for `compose.yaml`). It wins over the `APIFY_PROXY_*` variables.
  - With no upstream the Actor refuses to start unless `ROTATOR_ALLOW_DIRECT=true`. The rotator's own default is to go direct, which on the platform would crawl from the Actor's address and defeat the pool, so the Actor flips that default.
- **Per-host limits come from the Actor input** (`hostRates`, the rotator's `host=rate/unit[:burst=N]` syntax, default `nrpzs.uzis.cz=1/s`). They reach the rotator as `ROTATOR_RATE`, so GCRA spacing is enforced for every request the crawler makes, `robots.txt` included.
- **Local runs reach the fixture site through the upstream, by name.** The tinyproxy containers cannot reach a server bound to the host's loopback, so the fixture runs on the compose network and the crawl starts at `http://fixture:8080/poskytovatele/`. The rotator needs `ROTATOR_ALLOW_PRIVATE_TARGETS=true` for that run: with the destination policy on it resolves the name on the host, where `fixture` does not exist. With it on, the rotator passes the name to the upstream, which resolves it. The setting is off by default and never set on the platform. The rate-limit key is the host name `fixture`.
- **`robots.txt` uses Crawlee's built-in support** (`respectRobotsTxtFile` in Crawlee 4.0.0-rc.3, which wraps `robots-parser`), so no extra library is added. The crawler fetches it through the same session, proxy and user agent as pages. The seam test proves that: the fixture sees `/robots.txt` with the upstream's `Via` header and never sees the disallowed path.
- **Records are validated with Ajv against the workspace package.** `createRecordValidator` compiles `providerRecordV1Schema` from `@espoem/proxyloom-contracts` with `Ajv2020` (strict mode). The generated schema has two gaps against the Pydantic model and the review checklist: it does not check the IČO modulo-11 checksum (Pydantic does, in an `AfterValidator`) and it accepts control characters in strings. The validator adds both checks. They should move into the contract, as a change request on `packages/contracts`: a `pattern` cannot express the checksum, so the schema needs a custom keyword or the check stays in each consumer, and the control-character rule belongs in the `NonEmptyStr` pattern. `ajv-formats` is not used: its last release (3.0.1, March 2024) is older than the 18-month rule, so the one format the schema needs, `uri`, is registered by hand and backed by `z.url()`.
- **Platform packaging.** `apify push` uploads one directory, but the Actor depends on two workspace packages. `nx run actor:bundle` runs `pnpm deploy --prod` into `tmp/actor-bundle` with the musl and glibc native modules for Linux on x64 and arm64 (Crawlee's `impit` and `fs-storage` ship per-platform binaries, and the base image is Alpine), then copies `.actor/`. That directory is the Docker build context. The Dockerfile is based on `docker.io/apify/actor-node:26` pinned to its multi-arch index digest and removes the base image's own `node_modules`, which holds Crawlee 3 and makes the Apify SDK refuse to start. The first platform deploy (`apify push` from CI) is a later ticket.

## Alternatives considered

- **The rotator as a compose service with the Actor connecting to it.** It would match a future ECS shape, but it has no platform counterpart: on the Free plan the rotator must run inside the Actor, so the local setup would test a topology that production does not have. Two code paths (service and in-process) cost more than one.
- **The rotator on ECS in front of Apify Proxy.** Rejected in ADR 3: the Free plan refuses connections from outside the platform.
- **Crawlee's own `ProxyConfiguration` with Apify Proxy and no rotator.** It would skip per-host GCRA, `Retry-After` handling and the breaker, which is the point of the project.
- **`robots-parser` used directly.** Crawlee 4.0.0-rc.3 already depends on it and applies it in `enqueueLinks` and before every request.

## Consequences

- One topology everywhere. A difference between local and platform runs is only the upstream list and `ROTATOR_ALLOW_PRIVATE_TARGETS`.
- Crawlee fingerprinting is off (`fingerprint: {}` on the session pool) and the HTTP client sends the honest `proxyloom-actor/<version>` user agent. The crawler is polite but identifiable, and `robots.txt` rules for `*` apply.
- The NRPZS selectors in `apps/actor/src/nrpzs.ts` are verified against the fixture only. The fixture mimics the NRPZS list and detail structure from the spec, but no live crawl of `nrpzs.uzis.cz` ran in this ticket, so a layout adapter for the real site may be needed.
- The Actor's per-record cost is one request per detail page. Pace is `hostRates`, not the crawler's concurrency.
