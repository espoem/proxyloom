# 5. Ingest pipeline

- Status: accepted
- Date: 2026-11-29

## Context

Actor output (provider.record.v1) must land in durable storage, be normalized by natural key with content-hash idempotency, and feed teleward through provider.upserted events.

## Decision

- **Ingest service** is a FastAPI app (`apps/ingest`) running behind AWS Lambda Web Adapter 1.1.0 (`public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:17cfd08eff1dfea3f6a9a1e9c65fdac80aa4919b6085e746615530f43f57d2f1`), so the same image runs locally and on Lambda.
- **POST /ingest** accepts a batch of `provider.record.v1` (list or `{records: [...]}`), validates with the Pydantic contracts, rejects bad input with RFC 9457 problem+json using fixed texts that never echo values.
- **Auth** uses a shared token from SSM SecureString (local: floci SSM), compared with `hmac.compare_digest`. Rate limiting runs before auth via middleware.
- **Raw payload** is stored in S3 under a content-addressed key (`raw/<sha256>.json`).
- **EventBridge** receives one CloudEvent per accepted record (`cz.espoem.proxyloom.provider.record.ingested.v1`).
- **SQS + DLQ** (maxReceiveCount=3) is provisioned by `scripts/bootstrap-ingest.sh` on floci.
- **Normalizer** (`apps/normalizer`) is a Python Lambda handler consuming SQS with partial batch failure responses. It upserts by `(ico, place_of_care_id)` with a content hash: unchanged hash is a no-op, a change writes a new version row and keeps history. It then emits `provider.upserted.v1`, validated against the published contract model before emit.
- **Database** uses pg8000 against PostgreSQL 18 (local floci RDS or compose Postgres).
- **Nx** projects use `@nxlv/python` with lint (ruff), typecheck (mypy strict), test (pytest) and integration targets.

## Consequences

- The normalizer is idempotent under redelivery and out-of-order delivery via content-hash checks.
- Tokens never reach clients or logs; SSM is the source of truth.
