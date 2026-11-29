# GCRA per-host rate limiter

The proxyloom rotator enforces a separate request rate for each target Source (such as `nrpzs.uzis.cz` or `ema.europa.eu`) using the Generic Cell Rate Algorithm (GCRA), backed by either an in-memory store or an atomic Valkey Lua store. This document states the algorithm, explains why GCRA fits polite crawling better than fixed windows, sliding windows, or token buckets, and justifies Lua scripting over optimistic `SET ... GET` retries in Valkey.

## 1. The GCRA algorithm

GCRA was standardized for Asynchronous Transfer Mode (ATM) traffic policing in ITU-T Recommendation I.371 (Traffic control and congestion control in B-ISDN) and the ATM Forum Traffic Management Specification Version 4.0 (`af-tm-0056.000`, April 1996) [1, 2]. ITU-T I.371 defines two equivalent formulations of `GCRA(T, τ)`: the Virtual Scheduling Algorithm and the Continuous-State Leaky Bucket Algorithm. The rotator implements the Virtual Scheduling form because it reduces all per-host state to one timestamp.

### Parameters

Each host policy has three parameters:

- **Rate (`R > 0`) and period (`P > 0`):** the target ceiling of `R` requests per `P` milliseconds.
- **Emission interval (`T`):** the nominal spacing between conforming requests, defined as `T = P / R`. For `nrpzs.uzis.cz=1/s`, `T = 1000 ms`.
- **Burst capacity (`B >= 1`, integer) and burst tolerance (`τ`):** the maximum number of back-to-back requests allowed immediately after an idle period. In GCRA terms, the delay variation tolerance is `τ = (B - 1) * T`. When `B = 1`, `τ = 0` and requests are strictly spaced by `T`.

### State transition

For each host key, the store keeps one scalar value: the **Theoretical Arrival Time (`TAT`)**, initialized to the arrival time `t` on the first request (or whenever the host has been idle so `TAT < t`).

When a request arrives at time `t`:

1. Check whether the host is currently paused by a previous `Retry-After` response (`paused_until > t`). If so, deny the request with `retry_after = ceil(paused_until - t)`, `reset_at = ceil(max(paused_until, stored_tat - τ))`, and leave `TAT` untouched.
2. Clamp the effective theoretical arrival time to the present: `tat = max(stored_tat, t)`.
3. Compute the earliest conforming arrival time: `allow_at = tat - τ`.
4. If `t < allow_at`, the request is non-conforming (excess burst). Deny it with `retry_after = ceil(allow_at - t)`, `reset_at = ceil(allow_at)` (the timestamp capacity next becomes available, `TAT - τ`, rather than full-refill `TAT`), and **do not modify** `stored_tat`.
5. Otherwise, the request conforms. Advance the state to `new_tat = tat + T`, persist `new_tat` with an expiry of at least `new_tat - t`, and compute remaining burst capacity:

```text
remaining = floor((t + τ + T - new_tat) / T)
```

Host bucket keys are the lowercase host without trailing dots, identical across HTTP and `CONNECT` requests. The port is not part of the key: a host-only policy (`example.com=1/s`) is one budget across all ports, so a client cannot multiply the rate by changing the port. The port stays only in the `server.port` metric attribute. Both `InMemoryRateLimitStore` (which calls the pure `evaluateGcra` function directly) and `ValkeyRateLimitStore` (which mirrors `evaluateGcra` inside `GCRA_CONSUME_LUA`) pass the same contract suite.

`InMemoryRateLimitStore` removes entries whose `TAT` and `paused_until` are both in the past, through lazy sweeps and an `unref()`'d periodic sweep timer, and caps the table at `maxEntries`. At the cap it never evicts a live entry, because evicting would let a client reset another host's budget or pause by sending many client-chosen keys. A request for a new key at the cap is denied with `Retry-After` of one emission interval (reason `rate_limit`), and a `pause` for a new key is dropped. Known keys keep working, and room returns as soon as expired entries are swept.

### Worked example

Take `ema.europa.eu=2/s:burst=3`. Then `T = 500 ms` and `τ = (3 - 1) * 500 = 1000 ms`.

| Arrival `t` (ms) | Prior `TAT` | `allow_at` | Decision | New `TAT` | `retry_after` | `remaining` |
| ---------------- | ----------- | ---------- | -------- | --------- | ------------- | ----------- |
| 0                | unset       | -1000      | allow    | 500       | 0             | 2           |
| 0                | 500         | -500       | allow    | 1000      | 0             | 1           |
| 0                | 1000        | 0          | allow    | 1500      | 0             | 0           |
| 0                | 1500        | 500        | deny     | 1500      | 500           | 0           |
| 500              | 1500        | 500        | allow    | 2000      | 0             | 0           |
| 10000            | 2000        | 9000       | allow    | 10500     | 0             | 2           |

Two properties follow from the table. First, denying the fourth request at `t = 0` tells the caller the exact wait (`500 ms`) needed to conform, without polling in a tight loop. Second, after an idle gap (`t = 10000`), clamping `tat = max(stored_tat, t)` refills burst capacity without any background timer or sweep job.

## 2. Why GCRA over alternative algorithms

Polite crawling requires smooth request spacing toward each Source, an explicit upper bound on short bursts, exact wait durations for pacing or `Retry-After` responses, and minimal shared state when several proxy replicas share Valkey [3].

| Algorithm                     | State per host                  | Boundary burst                      | Exact wait time            | Notes for proxyloom                                                                                                       |
| ----------------------------- | ------------------------------- | ----------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Fixed window counter**      | 1 integer + TTL                 | Up to `2x` limit across window edge | Window end only            | Permits `2R` requests in milliseconds around a minute boundary, violating target politeness.                              |
| **Sliding window log**        | `O(R)` timestamps               | Exact (`1x`)                        | Oldest timestamp + `P`     | Memory and sorted-set command cost grow linearly with request volume per window.                                          |
| **Sliding window counter**    | 2 integers                      | Approximate (weighted)              | Approximate                | Smoothing error allows occasional spikes and gives no exact next-slot timestamp.                                          |
| **Classic token bucket**      | 2 fields (tokens + last refill) | Bounded by bucket size `B`          | Derived from deficit       | Mathematically dual to GCRA, but needs two coupled state fields (token count and refill timestamp) instead of one scalar. |
| **GCRA (virtual scheduling)** | **1 scalar (`TAT`)**            | **Exact (`<= B`)**                  | **Exact (`allow_at - t`)** | Single timestamp per host, exact wait time, self-expiring TTL, no refill timers.                                          |

Classic token bucket and GCRA are equivalent in steady-state admission behavior, as Brandur Leach documents in his comparison of API rate limiters [3]. GCRA is the better fit here because virtual scheduling collapses token count and last-refill timestamp into a single number (`TAT`). That shrinks the Valkey state, removes floating-point token accumulation drift across partial refills, and directly produces both `retryAfterMs` and the key's `PEXPIRE` lifetime (`new_tat - t`).

## 3. Interaction with `Retry-After` and bounded backoff

GCRA governs proactive politeness; HTTP `429 Too Many Requests` (RFC 6585 §4) and `503 Service Unavailable` (RFC 9110 §15.6.4) govern reactive pressure from a target Source [4, 5].

- When a target returns `429` or `503` (on either HTTP forwarding or an upstream `CONNECT` reply) with a valid `Retry-After` header (RFC 9110 §10.2.3), the rotator parses delay-seconds or any of the three RFC 9110 HTTP-date forms via `parseRetryAfter`, caps the delay at `maxDelayMs`, and calls `store.pause(host, delayMs)`.
- The pause is scoped strictly to that host key and monotonic (`paused_until = max(existing, now + delay)`), so a shorter concurrent `Retry-After` never shortens an active pause and traffic to other hosts continues uninterrupted.
- While a host is paused, denied checks do not advance `TAT`, so once the pause expires the host resumes cleanly without having burned future slots.
- When `Retry-After` is absent or unparseable on an idempotent HTTP method (`GET`, `HEAD`, `PUT`, `DELETE`, `OPTIONS`, `TRACE`), the rotator falls back to full-jitter exponential backoff (`uniform(0, min(maxDelayMs, baseDelayMs * 2^attempt))`), following Marc Brooker's analysis showing that full jitter minimizes total work and avoids synchronized retry storms [6]. Non-idempotent methods (`POST`, `PATCH`) still honour `Retry-After` host pauses but are never retried automatically; the `429`/`503` response is returned directly to the caller.
- **Throttle metric semantics (`rotator.throttled`):** the proxy acquires a GCRA slot once per client request (not per upstream failover attempt) and increments `rotator.throttled` at most once per throttled client request — whether the request is delayed across one or more emission intervals in `wait` mode or rejected immediately in `reject` mode. Counting once per request instead of once per wait-loop iteration keeps `rotator.throttled / rotator.requests` bounded in `[0, 1]` under contention. Target metrics split the destination into `server.address` (host only) and `server.port` (numeric port) per OpenTelemetry semantic conventions.

## 4. Valkey atomicity: Lua scripting vs optimistic retry

When multiple rotator replicas run against Valkey, reading `TAT`, checking `paused_until`, computing `new_tat`, writing back, and updating `PEXPIRE` must execute atomically. Two viable Valkey patterns were evaluated:

1. **Optimistic compare-and-swap (`WATCH` + `GET` + `MULTI`/`EXEC`, or `SET ... GET` retry loop):** requires at least two round-trips per request in the uncontended case, fails with `EXEC` aborts under concurrent bursts across replicas, and risks retry amplification precisely when a host is hot. Furthermore, `SET ... GET` operates on a single string key and cannot check-before-write without overwriting first or adding a second round-trip [7].
2. **Server-side Lua script (`EVAL` / `EVALSHA`):** Valkey runs each Lua script atomically on its single-threaded command loop without interleaving other clients [8, 9]. The rotator registers two scripts via `ioredis.defineCommand`, which hashes each script once and executes it via `EVALSHA` (falling back to `EVAL` automatically on `NOSCRIPT`) [10].

Lua scripting is used for three reasons:

- **One round-trip under load:** check, conditional write, and `PEXPIRE` complete in a single network call with zero retry loops or livelock under burst contention.
- **Atomic multi-field state on one key:** storing `tat` and `paused_until` in a single hash key (`proxyloom:rotator:rl:<host>`) keeps every operation in `KEYS[1]`, which preserves Valkey Cluster single-slot compatibility and lets one `PEXPIRE` evict idle host entries automatically.
- **Single authoritative server clock across replicas:** both `GCRA_CONSUME_LUA` and `HOST_PAUSE_LUA` read `redis.call('TIME')` inside Valkey [11] instead of trusting each replica's local clock. Replicas with skewed system clocks therefore evaluate `TAT`, `allow_at`, and `paused_until` on one shared time base, while `InMemoryRateLimitStore` keeps using its injected `Clock` for fast deterministic unit tests.

## 5. Sources

1. ITU-T Recommendation I.371, _Traffic control and congestion control in B-ISDN_ (defines GCRA Virtual Scheduling and Continuous-State Leaky Bucket algorithms): [https://www.itu.int/rec/T-REC-I.371](https://www.itu.int/rec/T-REC-I.371) and March 2004 edition [https://www.itu.int/rec/T-REC-I.371-200403-I/en](https://www.itu.int/rec/T-REC-I.371-200403-I/en).
2. The ATM Forum Technical Committee, _Traffic Management Specification Version 4.0_, document `af-tm-0056.000`, April 1996 (GCRA reference specification).
3. Brandur Leach, _Scaling your API with rate limiters_ (GCRA vs token bucket and sliding window analysis): [https://brandur.org/rate-limiting](https://brandur.org/rate-limiting).
4. IETF RFC 6585, _Additional HTTP Status Codes_, Section 4 (`429 Too Many Requests`): [https://www.rfc-editor.org/rfc/rfc6585.html](https://www.rfc-editor.org/rfc/rfc6585.html).
5. IETF RFC 9110, _HTTP Semantics_, Section 10.2.3 (`Retry-After`), Section 9.3.6 (`CONNECT`), and Section 15.6.4 (`503 Service Unavailable`): [https://www.rfc-editor.org/rfc/rfc9110.html](https://www.rfc-editor.org/rfc/rfc9110.html).
6. Marc Brooker, AWS Architecture Blog, _Exponential Backoff And Jitter_: [https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/).
7. Valkey Documentation, `SET` command (`GET` option semantics): [https://valkey.io/commands/set/](https://valkey.io/commands/set/).
8. Valkey Documentation, _Scripting with Lua_ (single-threaded atomic script execution): [https://valkey.io/topics/eval-intro/](https://valkey.io/topics/eval-intro/) (and historical Redis reference: [https://redis.io/docs/latest/develop/programmability/eval-intro/](https://redis.io/docs/latest/develop/programmability/eval-intro/)).
9. Valkey Documentation, `EVAL` command: [https://valkey.io/commands/eval/](https://valkey.io/commands/eval/).
10. Valkey Documentation, `EVALSHA` command: [https://valkey.io/commands/evalsha/](https://valkey.io/commands/evalsha/).
11. Valkey Documentation, `TIME` command: [https://valkey.io/commands/time/](https://valkey.io/commands/time/).
