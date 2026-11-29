# Ingest pipeline runbook

## 1. Bootstrap local infra

```sh
podman run -d --name floci -p 127.0.0.1:4566:4566 -u root \
  --security-opt label=disable -v /run/podman/podman.sock:/var/run/docker.sock \
  docker.io/floci/floci:2.5.0
AWS_ENDPOINT_URL=http://localhost:4566 INGEST_TOKEN=dev-ingest-token \
  scripts/bootstrap-ingest.sh
```

## 2. Run the ingest service

```sh
cd apps/ingest
AWS_ENDPOINT_URL=http://localhost:4566 INGEST_TOKEN=dev-ingest-token \
  uv run --no-sync uvicorn proxyloom_ingest.main:app --host 127.0.0.1 --port 8080
```

## 3. Tests

```sh
mise exec -- pnpm nx run ingest:test
mise exec -- pnpm nx run normalizer:test
mise exec -- pnpm nx run normalizer:integration
```

## 4. Teardown

```sh
podman rm -f floci
```
