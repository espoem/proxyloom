# proxyloom

Ingestion pipeline for public healthcare provider data.

- An Apify Actor in a container crawls public registries (NRPZS, EMA EPAR).
- Rotating HTTP proxy with per-host rate limiting.
- FastAPI service with Pydantic models validates and serves normalized records.
- Event-driven processing on AWS (EventBridge, SQS, Lambda), testable locally with floci.

Status: under active development.

## Quick start

You need [mise](https://mise.jdx.dev) and Podman (or Docker).

```sh
mise install
pnpm install
uv sync --all-packages
hk install --mise
pnpm check            # Nx lint, typecheck, test, build (TypeScript and Python)
hk check --all        # formatters and the other linters CI runs
```

The [local runbook](docs/runbooks/local.md) covers the details.

## Documentation

- [GLOSSARY.md](GLOSSARY.md): the domain language used in code, APIs, events, and docs.
- [Architecture decision records](docs/adr/).
- [Local runbook](docs/runbooks/local.md).
- [PRODUCT.md](PRODUCT.md) and [DESIGN.md](DESIGN.md).
