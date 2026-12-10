# Ingest pipeline runbook

Every command runs from the repository root. Set `FLOCI_PORT` to a free port when 4566 is taken (for example by another floci); the commands below read it.

## 1. Bootstrap local infra

```sh
export FLOCI_PORT=${FLOCI_PORT:-4566} # set FLOCI_PORT to another free port, e.g. 4567, when 4566 is busy
podman run -d --name floci -p 127.0.0.1:${FLOCI_PORT}:4566 -u root \
  --security-opt label=disable -v /run/podman/podman.sock:/var/run/docker.sock \
  docker.io/floci/floci:2.5.0
podman run -d --name ingest-postgres -p 127.0.0.1:${PG_PORT:-5433}:5432 \
  -e POSTGRES_USER=proxyloom -e POSTGRES_PASSWORD=proxyloom -e POSTGRES_DB=proxyloom \
  docker.io/library/postgres:18.7-alpine
{ AWS_ENDPOINT_URL=http://localhost:${FLOCI_PORT} INGEST_TOKEN=dev-ingest-token scripts/bootstrap-ingest.sh \
    && echo "FLOCI_PORT=${FLOCI_PORT}"; } > "${TMPDIR:-/tmp}/proxyloom-ingest.env"
cat "${TMPDIR:-/tmp}/proxyloom-ingest.env"
```

Every run creates resources with names unique to it (the file lists them as `KEY=value` lines, queue URLs against the endpoint you gave, and ends with the `FLOCI_PORT` the later steps read after sourcing it); a failed run removes only what it created. Set `PROXYLOOM_RESOURCE_SUFFIX=<name>` to rerun against fixed names.

## 2. Migrate the database

The normalizer never issues DDL. Apply the migrations once per deploy; concurrent migrators are serialized by an advisory lock. `0001` creates the provider tables; `0002` adds the EMA medicine tables, the NRPZS acknowledgement column and CHECK constraints that pin the acknowledgement of every row to its Source, all additively.

```sh
DATABASE_URL=postgresql://proxyloom:proxyloom@localhost:${PG_PORT:-5433}/proxyloom \
  mise exec -- uv run --no-sync python -m proxyloom_normalizer.migrate
```

## 3. Run the ingest service

```sh
cd apps/ingest
set -a && . "${TMPDIR:-/tmp}/proxyloom-ingest.env" && set +a
AWS_ENDPOINT_URL=http://localhost:${FLOCI_PORT} AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  uv run --no-sync uvicorn proxyloom_ingest.main:app --host 127.0.0.1 --port 8080
```

The service reads the token from the SSM parameter the bootstrap created and caches it for `TOKEN_CACHE_TTL_SECONDS` (default 300). A batch is `{"crawled_at": <RFC 3339 with offset>, "sequence_start": 0, "records": [...]}`: the producer's crawl time and the record position order the events, and a `crawled_at` more than `MAX_CLOCK_SKEW_SECONDS` (300) ahead of the ingest clock is refused.

From another terminal, send a batch (the token is the one the bootstrap stored):

```sh
INGEST_TOKEN=dev-ingest-token
curl -sS -X POST http://127.0.0.1:8080/ingest -H "x-ingest-token: ${INGEST_TOKEN}" -H 'content-type: application/json' \
  -d '{"crawled_at":"2026-11-29T10:00:00+00:00","records":[{"ico":"27082512","place_of_care_id":"P1","name":"Nemocnice","provider_type":"nemocnice","specialties":["interní"],"address":{"region":"Hlavní město Praha","district":"Praha","municipality":"Praha","postal_code":"15000"}}]}'
```

### EMA medicines

The last call of a crawl, `POST /ingest/finished` (same token), carries `{crawl_id, crawled_at, finished_at, providers_sent, medicines_sent}` and becomes the event `cz.espoem.proxyloom.crawl.finished.v1` on the bus, under its own source `cz.espoem.proxyloom.crawl`; the deployed accuracy evaluation starts from it ([ADR 13](../adr/0013-accuracy-evaluation-after-each-crawl.md)). `crawl_id` is lowercase letters, digits and hyphens, at most 63 characters. It answers 202 with the crawl id. A malformed body or a `finished_at` in the future answers 400, a wrong token 401.

EMA records go to their own route, `POST /ingest/medicines`, with the same token, batch shape, limits and rate-limit bucket. A batch holds `medicine.record.v1` records, each with its `acknowledgement`. With the service from the previous step running, from another terminal:

```sh
INGEST_TOKEN=dev-ingest-token
curl -sS -X POST http://127.0.0.1:8080/ingest/medicines -H "x-ingest-token: ${INGEST_TOKEN}" -H 'content-type: application/json' \
  -d '{"crawled_at":"2026-11-29T10:00:00+00:00","records":[{"product_number":"EMEA/H/C/004174","name":"Ozempic","active_substance":"semaglutide","authorisation_status":"authorised","authorised_on":"2018-02-08","marketing_authorisation_holder":"Novo Nordisk A/S","epar_url":"https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic","acknowledgement":{"source":"ema","licence":"EMA legal notice","notice_url":"https://www.ema.europa.eu/en/about-us/legal-notice","credited_to":"European Medicines Agency"}}]}'
```

It answers `{"accepted":1,...}`. A batch that fails the contract (a trailing newline or an all-zero product number, a missing or foreign `acknowledgement`, an NRPZS record) gets a fixed 400 problem and emits nothing. The ingested event is `cz.espoem.proxyloom.medicine.record.ingested.v1` with the same string as its detail type. Read it from the queue the bootstrap created:

```sh
set -a && . "${TMPDIR:-/tmp}/proxyloom-ingest.env" && set +a
AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=eu-north-1 \
  aws --endpoint-url http://localhost:${FLOCI_PORT} sqs receive-message --queue-url "${MAIN_QUEUE_URL}" \
  --wait-time-seconds 5 --query 'Messages[0].Body' --output text | grep -o '"detail-type":"[^"]*"'
```

It prints `"detail-type":"cz.espoem.proxyloom.medicine.record.ingested.v1"`. After the normalizer has upserted the record, the outbox event leaves with detail type `cz.espoem.proxyloom.medicine.upserted.v1`; the detail type always equals the CloudEvent `type`, and consumers match on it (ADR 6). Check the schema the migration made:

```sh
podman exec ingest-postgres psql -U proxyloom -d proxyloom -c '\d medicines' -c 'SELECT version FROM schema_migrations ORDER BY version'
```

Behind a reverse proxy, set `TRUSTED_PROXY_HOPS` to the number of trusted proxies so the rate limit keys on the address the nearest proxy appended to `X-Forwarded-For`. The default 0 ignores the header. Bodies over `MAX_BODY_BYTES` (default 200000) get 413.

## 4. Build and smoke-test the image

```sh
podman build -f apps/ingest/Dockerfile -t proxyloom-ingest:local .
podman run -d --name ingest-smoke -p 127.0.0.1:18080:8080 -e INGEST_TOKEN=dev-ingest-token proxyloom-ingest:local
curl --retry 10 --retry-connrefused --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:18080/health
podman rm -f ingest-smoke
```

## 5. Tests

```sh
mise exec -- pnpm nx run ingest:test
mise exec -- pnpm nx run normalizer:test
mise exec -- pnpm nx run normalizer:integration
```

The integration target covers both Sources: the NRPZS invariants and the same ones for EMA medicines (ordering, hash no-op, versions, outbox, the key constraints in the database), the `0002` migration over seeded legacy rows, and the pipeline from `/ingest/medicines` through floci to `cz.espoem.proxyloom.medicine.upserted.v1`.

The integration target uses Testcontainers (Postgres 18 and floci). With Podman on macOS export `DOCKER_HOST=unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')` and `TESTCONTAINERS_RYUK_DISABLED=true` first; it picks its own free ports.

## 6. Teardown

```sh
podman rm -f floci ingest-postgres
```
