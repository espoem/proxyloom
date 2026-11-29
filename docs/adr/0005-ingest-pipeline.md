# 5. Ingest pipeline

- Status: accepted
- Date: 2026-11-29

## Context

Actor output (provider.record.v1) must land in durable storage, be normalized by natural key with content-hash idempotency, and feed teleward through provider.upserted events.

## Decision

- **Ingest service** is a FastAPI app (`apps/ingest`) running behind AWS Lambda Web Adapter 1.1.0 (`public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:17cfd08eff1dfea3f6a9a1e9c65fdac80aa4919b6085e746615530f43f57d2f1`), so the same image runs locally and on Lambda.
- **POST /ingest** accepts a batch of `provider.record.v1` (a list or `{records: [...]}`, at most 100 records), parses it once with the `IngestBatch` Pydantic schema over the contracts models, and rejects bad input with RFC 9457 problem+json using fixed texts that never echo values. The body is capped (`MAX_BODY_BYTES`, default 200000, so one CloudEvent fits the 256 KB EventBridge entry) by the declared Content-Length and again while streaming; an oversize body gets 413 before any parsing.
- **Auth** uses a shared token from SSM SecureString (local: floci SSM), compared as bytes with `hmac.compare_digest`; an empty token or expected value fails closed. Rate limiting runs before auth. The rate-limit key is the TCP peer unless `TRUSTED_PROXY_HOPS` says how many proxies to believe in `X-Forwarded-For`, because the header is client-controlled.
- **Raw payload** is stored in S3 under a content-addressed key (`raw/<sha256>.json`).
- **EventBridge** receives one CloudEvent per accepted record (`cz.espoem.proxyloom.provider.record.ingested.v1`) in PutEvents calls of at most 10 entries; a non-zero `FailedEntryCount` is an error. The event `time` (one per request) and `id` (`<digest>-<position>`) are the ordering key. The CloudEvent `traceparent` is set from the incoming trace (or a new trace) by the OpenTelemetry SDK.
- **SQS + DLQ** (maxReceiveCount=3) is provisioned by `scripts/bootstrap-ingest.sh` on floci.
- **Normalizer** (`apps/normalizer`) is a Python Lambda handler consuming SQS with partial batch failure responses. It upserts by `(ico, place_of_care_id)` with a guarded `INSERT ... ON CONFLICT DO UPDATE ... WHERE (stored time, stored id) < (incoming time, incoming id)`: an event that is not newer is a no-op, an unchanged hash only advances the ordering key, and a changed hash writes a version row, keeping history. Events for one key are serialized by a transaction advisory lock. Out-of-order events that lose the guard are dropped, not stored as history.
- **Outbox**: the `provider.upserted.v1` event is built (validated against the contract model, `dataschema` pinned to the installed `proxyloom-contracts` version) and inserted into the `outbox` table in the same transaction as the state change. After commit the handler sends the key's unsent rows and marks them sent. A failed PutEvents leaves the row unsent and fails the message; the redelivery sends it. Delivery is at-least-once with a stable event id (`<natural_key>:<version>`).
- **Tracing**: both services run the OpenTelemetry SDK (OTLP/HTTP export when `OTEL_EXPORTER_OTLP_ENDPOINT` is set). The normalizer continues the trace from the ingested event and stamps the emitted event with a child `traceparent`.
- **Database** is PostgreSQL 18 via pg8000 and `DATABASE_URL` (`?sslmode=require` for RDS). The schema is the SQL migration `0001_init.sql`, applied by `python -m proxyloom_normalizer.migrate` under a session advisory lock; the handler issues no DDL.
- **Image**: `apps/ingest/Dockerfile` builds from the repository root in two stages (uv, frozen lock, contracts installed from the workspace) and runs as uid 10001 with the digest-pinned Lambda Web Adapter.
- **Nx** projects use `@nxlv/python` with lint (ruff), typecheck (mypy strict), test (pytest) and integration targets.

## Consequences

- The normalizer is idempotent under redelivery and out-of-order delivery by the ordering key, proven on real Postgres by `apps/normalizer/tests/integration/test_store.py`.
- Tokens never reach clients or logs; SSM is the source of truth.
- The in-memory rate limiter is per Lambda instance; a shared limiter is a later decision.
