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
AWS_ENDPOINT_URL=http://localhost:${FLOCI_PORT} INGEST_TOKEN=dev-ingest-token \
  scripts/bootstrap-ingest.sh
```

Set `PROXYLOOM_RESOURCE_SUFFIX=auto` to give every resource a name unique to the run (a failed run then removes what it created). The script prints the queue URLs against the endpoint it was given.

## 2. Migrate the database

The normalizer never issues DDL. Apply the migrations once per deploy; concurrent migrators are serialized by an advisory lock.

```sh
DATABASE_URL=postgresql://proxyloom:proxyloom@localhost:${PG_PORT:-5433}/proxyloom \
  mise exec -- uv run --no-sync python -m proxyloom_normalizer.migrate
```

## 3. Run the ingest service

```sh
cd apps/ingest
AWS_ENDPOINT_URL=http://localhost:${FLOCI_PORT} AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  INGEST_TOKEN=dev-ingest-token \
  uv run --no-sync uvicorn proxyloom_ingest.main:app --host 127.0.0.1 --port 8080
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

The integration target uses Testcontainers (Postgres 18 and floci). With Podman on macOS export `DOCKER_HOST=unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')` and `TESTCONTAINERS_RYUK_DISABLED=true` first; it picks its own free ports.

## 6. Teardown

```sh
podman rm -f floci ingest-postgres
```
