# 5. Ingest pipeline

- Status: accepted
- Date: 2026-11-29

## Context

Actor output (provider.record.v1) must land in durable storage, be normalized by natural key with content-hash idempotency, and feed teleward through provider.upserted events.

## Decision

- **Ingest service** is a FastAPI app (`apps/ingest`) running behind AWS Lambda Web Adapter 1.1.0 (`public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:17cfd08eff1dfea3f6a9a1e9c65fdac80aa4919b6085e746615530f43f57d2f1`), so the same image runs locally and on Lambda.
- **POST /ingest** accepts a batch `{crawled_at, sequence_start, records}` of `provider.record.v1` (at most 100 records; `crawled_at` is the Actor run's crawl time with a UTC offset, `sequence_start` the position of the first record in the run, default 0), parses it once with the `IngestBatch` Pydantic schema over the contracts models, and rejects bad input with RFC 9457 problem+json using fixed texts that never echo values. The body is capped (`MAX_BODY_BYTES`, default 200000, so one CloudEvent fits the 256 KB EventBridge entry) by the declared Content-Length and again while streaming; an oversize body gets 413 before any parsing.
- **Auth** uses a shared token from SSM SecureString (local: floci SSM), compared as bytes with `hmac.compare_digest`; the SSM value is cached for `TOKEN_CACHE_TTL_SECONDS` (default 300, so a rotation takes effect within the TTL, and an expired value is never served after a failed refresh) and the boto3 clients are created once per process; an empty token or expected value fails closed. Rate limiting runs before auth. The rate-limit key is the TCP peer unless `TRUSTED_PROXY_HOPS` says how many proxies to believe in `X-Forwarded-For`, because the header is client-controlled.
- **Raw payload** is stored in S3 under a content-addressed key (`raw/<sha256>.json`).
- **EventBridge** receives one CloudEvent per accepted record (`cz.espoem.proxyloom.provider.record.ingested.v1`) in PutEvents calls of at most 10 entries; a non-zero `FailedEntryCount` is an error. The event `time` is the batch's `crawled_at` and the event `id` is `<position, 12 digits>-<first 16 hex of the body digest>`, where position is `sequence_start + index`; that pair is the ordering key (see Ordering key below). The CloudEvent `traceparent` is set from the incoming trace (or a new trace) by the OpenTelemetry SDK.
- **SQS + DLQ** (maxReceiveCount=3) is provisioned by `scripts/bootstrap-ingest.sh` on floci.
- **Normalizer** (`apps/normalizer`) is a Python Lambda handler consuming SQS with partial batch failure responses. It upserts by `(ico, place_of_care_id)` with a guarded `INSERT ... ON CONFLICT DO UPDATE ... WHERE (stored time, stored id) < (incoming time, incoming id)`: an event that is not newer is a no-op, an unchanged hash only advances the ordering key, and a changed hash writes a version row, keeping history. Events for one key are serialized by a transaction advisory lock. Out-of-order events that lose the guard are dropped, not stored as history.
- **Outbox**: the `provider.upserted.v1` event is built (validated against the contract model; the `dataschema` URL names the tag `contracts-v<installed proxyloom-contracts version>`, which resolves once the release PR bumps the package to 0.1.0 and tags it; a test asserts the URL equals that form) and inserted into the `outbox` table in the same transaction as the state change. After commit the handler sends the key's unsent rows and marks them sent. A failed PutEvents leaves the row unsent and fails the message; the redelivery sends it. Delivery is at-least-once with a stable event id (`<natural_key>:<version>`).
- **Tracing**: both services run the OpenTelemetry SDK (OTLP/HTTP export when `OTEL_EXPORTER_OTLP_ENDPOINT` is set). The normalizer continues the trace from the ingested event and stamps the emitted event with a child `traceparent`.
- **Database** is PostgreSQL 18 via pg8000 and `DATABASE_URL` (`?sslmode=require` for RDS). The schema is the SQL migration `0001_init.sql`, applied by `python -m proxyloom_normalizer.migrate` under a session advisory lock; the handler issues no DDL.
- **Image**: `apps/ingest/Dockerfile` builds from the repository root in two stages (uv, frozen lock, contracts installed from the workspace) and runs as uid 10001 with the digest-pinned Lambda Web Adapter.
- **Nx** projects use `@nxlv/python` with lint (ruff), typecheck (mypy strict), test (pytest) and integration targets.

## Ordering key

The normalizer applies an event only if its (event time, event id) is strictly newer than the stored one, so the key must mean the same on every ingest instance. Options weighed:

- Ingest wall clock (round 1): rejected. Lambda instances have independent clocks; an instance running minutes slow stamps a fresher record with a key that loses to an older record, and the guard discards it for good (reproduced in review).
- Server-side monotonic sequence (a Postgres sequence at ingest): rejected for now. It would make the ingest service depend on the database and order records by arrival, which is exactly what out-of-order delivery breaks.
- Producer-side key (chosen): the Actor stamps the run once (`crawled_at`) and the record position orders records within it. Every record of a run shares one clock reading, a later run always carries a later `crawled_at`, and redelivery or a retried POST of the same body yields the identical key and is a no-op. Remaining trust: the producer's clock is the single time source, `crawled_at` is bounded to at most `MAX_CLOCK_SKEW_SECONDS` (300) ahead of the ingest clock so one bad batch cannot park a key in the far future, and a run that starts later than a previous one must not report an earlier `crawled_at`. Tests: `test_event_ordering_key_comes_from_the_producer_not_this_instances_clock` (ingest clocks 10 minutes apart produce the same key) and `test_a_fresher_crawl_wins_whatever_order_the_batches_arrive_in` (floci and Postgres).

## Consequences

- The normalizer is idempotent under redelivery and out-of-order delivery by the ordering key, proven on real Postgres by `apps/normalizer/tests/integration/test_store.py`.
- Tokens never reach clients or logs; SSM is the source of truth.
- Shared helpers (checked PutEvents in chunks of 10, the OpenTelemetry bootstrap and traceparent helpers) live in the `proxyloom-runtime` workspace package (`packages/runtime`), used by both services; the contracts package stays free of runtime dependencies.
- `ProviderRecord` holds its collections as tuples, so a record cannot change after validation and the content hash always describes the stored payload.
- The in-memory rate limiter is per Lambda instance; a shared limiter is a later decision.
