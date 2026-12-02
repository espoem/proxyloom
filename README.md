# proxyloom

Ingestion pipeline for public healthcare provider data.

- An Apify Actor in a container crawls public registries (NRPZS, EMA EPAR).
- Rotating HTTP proxy with per-host rate limiting.
- FastAPI service with Pydantic models validates and serves normalized records.
- Event-driven processing on AWS (EventBridge, SQS, Lambda), testable locally with floci.

Status: under active development.

## Accuracy evaluation

<!-- accuracy-table:start -->

No accuracy evaluation has run yet. The first real run happens in deploy slice 24; run `mise exec -- pnpm nx run normalizer:integration` to check the known-answer seam without writing numbers to this table.
<!-- accuracy-table:end -->

Regenerate this table after a real run with `mise exec -- uv run python scripts/render_accuracy_table.py`.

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
