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
- **Per-host limits come from the Actor input** (`hostRates`, the rotator's `host=rate/unit[:burst=N]` syntax, default `nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1` (one entry per Source host; `DEFAULT_HOST_RATES` in `apps/actor/src/input.ts`), validated at the input boundary with the rotator's own `parseHostRates`, so a bad value is an input error before the rotator starts). They reach the rotator as `ROTATOR_RATE`, so GCRA spacing is enforced for every request the crawler makes, `robots.txt` included.
- **`okres` is mandatory on NRPZS start URLs.** The detail pages print no region or district, so a list not filtered to one district yields no valid record. `parseActorInput` refuses an `nrpzs.uzis.cz` `startUrl` whose `okres` is not a known district code (for example `CZ0642`) before the rotator starts.
- **Local runs reach the fixture site through the upstream, by name.** The tinyproxy containers cannot reach a server bound to the host's loopback, so the fixture runs on the compose network and the crawl starts at `http://fixture:8080/poskytovatele/`. The rotator needs `ROTATOR_ALLOW_PRIVATE_TARGETS=true` for that run: with the destination policy on it resolves the name on the host, where `fixture` does not exist. With it on, the rotator passes the name to the upstream, which resolves it. The setting is off by default and never set on the platform. The rate-limit key is the host name `fixture`.
- **`robots.txt` uses Crawlee's built-in support** (`respectRobotsTxtFile` in Crawlee 4.0.0-rc.3, which wraps `robots-parser`), so no extra library is added. The crawler fetches it through the same session, proxy and user agent as pages. The seam test proves that: the fixture sees `/robots.txt` with the upstream's `Via` header and never sees the disallowed path.
- **Records are validated with Ajv against the workspace package, and the contract carries every rule.** `createRecordValidator` compiles `providerRecordV1Schema` from `@espoem/proxyloom-contracts` with `Ajv2020` (strict mode). Fix round 1 moved the rules that used to live only in the Actor into `packages/contracts`, and tightened `provider.record.v1` before its first release:
  - `NonEmptyStr` rejects C0, DEL and C1 control characters and whitespace-only values, and it no longer strips. A value that validates is stored as given, so the Actor pushes exactly what Pydantic would store.
  - `contacts.website` is an `http` or `https` URL kept as the raw string (`HttpUrlStr`): `javascript:`, `data:`, `file:` and `ftp:` are refused, control characters and spaces are refused, and the length is capped at 2048. Pydantic's own URL types lowercase hosts, apply IDNA and percent-encode, which would make the producer and the consumer hold different strings.
  - `contacts.email` rejects control characters.
  - The IČO modulo-11 checksum cannot be written as a JSON Schema pattern, so the schema declares `"x-checksum": "ico-mod11"` on `ico`, Pydantic implements it, and the Actor registers that keyword with Ajv.
  - One shared table, `packages/contracts/tests/hostile_record_cases.json`, runs against Pydantic (`test_hostile_record_cases.py`) and against the Actor's Ajv validator (`record-validator.spec.ts`), so the two cannot drift. There is no changelog to update: release-please writes it from the commit.
  - `ajv-formats` is not used: its last release (3.0.1, March 2024) is older than the 18-month rule, so the one format the schema needs, `uri`, is registered by hand and backed by `z.url()`.
- **Platform packaging.** `apify push` uploads one directory, but the Actor depends on two workspace packages. `nx run actor:bundle` runs `pnpm deploy --prod` into `tmp/actor-bundle` with the musl and glibc native modules for Linux on x64 and arm64 (Crawlee's `impit` and `fs-storage` ship per-platform binaries, and the base image is Alpine), then copies `.actor/`. That directory is the Docker build context. The Dockerfile is based on `docker.io/apify/actor-node:26` pinned to its multi-arch index digest and removes the base image's own `node_modules`, which holds Crawlee 3 and makes the Apify SDK refuse to start. The first platform deploy (`apify push` from CI) is a later ticket.

- **Process lifecycle.** `src/main.ts` installs the `SIGTERM` and `SIGINT` handlers first and only then imports the rest, so a signal during module loading, `Actor.init` or input parsing drains: the Actor writes an `OUTPUT` with zero counts and exits 0. Only a signal that arrives before Node has run the first line of `main.js` (about the first 50 ms) gets the OS default, termination by the signal. A run fails (exit 1, a terminal `Failed:` status message) when no page was fetched, or when requests failed and either nothing was pushed or more than half of the requests failed. A total upstream outage makes the `robots.txt` fetch fail with a 5xx, which RFC 9309 reads as "disallow everything", so it ends with zero requests; the "no page fetched" rule catches that case. A run that was asked to stop is never a failure.
- **The image runs as `myuser` (uid 100, gid 101)**, given by number so Kubernetes can verify `runAsNonRoot`.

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

## Note (2026-12-11): residential exit on the platform

The first platform run went through the default `auto` username, which on the free plan means the datacenter group. Both Sources refused it: `nrpzs.uzis.cz` let every `CONNECT` time out, and EMA answered 403. A probe with `groups-RESIDENTIAL,country-CZ` fetched both (run `ofld5yyhKfbwE0vzP`, 0.0009 USD, residential transfer billed from the prepaid usage). `.actor/actor.json` now sets `APIFY_PROXY_USERNAME` to that value. `apify push` copies it to the version, and a version's variables take effect only at the next build.
