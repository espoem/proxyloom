# 14. Consume npm scrapers and remove Apify runtime

- Status: accepted
- Date: 2026-12-15

## Context

`proxyloom` previously maintained an in-repo Apify Actor and Crawlee-based crawler in `apps/actor`, along with `tools/apify` (`apify-cli`), `scripts/actor-platform-bundle.sh`, `scripts/apify-run.ts`, `docs/runbooks/actor.md`, and `apify-push` / `apify-run` jobs in `.github/workflows/deploy.yml`.

The NRPZS and EMA EPAR scrapers have been extracted to `espoem/apify-actors` and published to GitHub Packages as standalone, zero-Apify npm libraries (`@espoem/nrpzs-scraper` and `@espoem/ema-epar-scraper`). Keeping a duplicate ~5k LOC crawler and Apify platform glue inside `proxyloom` creates drift, doubles maintenance, slows CI and deploys, and couples the repository to `apify` and `crawlee`.

## Decision

Adopt **Variant A** (decided in `espoem/proxyloom#59` and `espoem/apify-actors#42`):

- **Keep `@proxyloom/rotator` 100% internal to `proxyloom`.** The rotator remains a workspace package (`apps/rotator`), never published externally. `apps/actor` runs it in-process as an HTTP forward proxy and injects a thin Node `http`/`https` `transport` (`createRotatorTransport`) into the npm scrapers.
- **Consume exact-pinned first-party scraper packages from GitHub Packages.** `apps/actor` depends on exact versions of `@espoem/nrpzs-scraper` and `@espoem/ema-epar-scraper` from `https://npm.pkg.github.com`. Their exact `name@version` pins (never wildcards) are listed in `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, preserving the 14-day supply-chain gate for all third-party packages.
- **Zero Apify runtime or platform fees in `proxyloom`.** `apps/actor` passes `enablePayPerEvent: false` and `noopChargeCallback` to both scrapers, delivers validated records directly through `IngestSink`, and runs on `node:26-alpine` without `apify`, `crawlee`, or `apify/actor-node`.
- **Remove Apify platform baggage.** Delete `tools/apify/`, `scripts/apify-run.ts`, `scripts/apify-run.spec.ts`, `scripts/actor-platform-bundle.sh`, `docs/runbooks/actor.md`, `apps/actor/.actor/`, the `actor-integration` CI job, and the `apify-push` / `apify-run` jobs in `.github/workflows/deploy.yml`.
- **Track scraper updates via self-hosted Renovate.** `renovate.json5` configures `npm.pkg.github.com` with `GITHUB_PACKAGES_TOKEN` (`RENOVATE_GITHUB_PACKAGES_TOKEN`) and groups `@espoem/nrpzs-scraper` and `@espoem/ema-epar-scraper` updates.

## Consequences

- `proxyloom` drops the `apify`, `crawlee`, `@crawlee/*`, `ajv`, and `apify-cli` dependencies and ~5k LOC of duplicated extractor/crawler code.
- End-to-end OpenTelemetry tracing (`crawl run` -> `ingest batch` -> `normalize record` -> `provider.upserted`), the Helm chart (`deploy/helm/proxyloom`), `scripts/k8s-smoke.sh`, and `apps/normalizer/tests/integration/test_trace_seam.py` continue to work unchanged via `ACTOR_INPUT_FILE` / `ACTOR_OUTPUT_FILE`.
- CI jobs that run `pnpm install` (`checks`, `ingest-pipeline-integration`, `kubernetes-smoke`) declare `packages: read` and pass `GITHUB_TOKEN` to `setup-workspace` so GitHub Packages serves `@espoem/*-scraper`.
- Public Apify Actor hosting and pay-per-event monetization live solely in `espoem/apify-actors`.
