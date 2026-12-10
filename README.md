# proxyloom

Ingestion pipeline for public healthcare provider data.

- An Apify Actor in a container crawls public registries (NRPZS, EMA EPAR).
- A rotating HTTP proxy carries every request. Its per-host limit is per tunnel: over HTTPS one CONNECT tunnel carries several requests, so the crawler's per-host pacing is the layer that enforces the rate (G-30).
- A FastAPI service with Pydantic models validates records and stores them.
- Event-driven processing on AWS (EventBridge, SQS, Lambda), testable locally with floci.
- An accuracy evaluation compares the normalized data with the official NRPZS and EMA files; in the AWS deployment it starts by itself after each crawl and stores one result per crawl in S3 ([ADR 13](docs/adr/0013-accuracy-evaluation-after-each-crawl.md)).

Status: under active development. The accuracy section says what the Actor reads from the live Sources today.

## Coverage matrix

Each row names the technology, the files that use it, the tests that prove it and the ADR that records the decision (or "none", when no ADR weighed an alternative). `scripts/docs-index.spec.ts` checks that every linked file uses the technology in code, not in a comment, and that every linked ADR names it.

| Technology                      | Where                                                                                                                                                                                     | Proof                                                                                                                                                                                                               | ADR                                                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| FastAPI                         | [ingest service](apps/ingest/proxyloom_ingest/main.py)                                                                                                                                    | [test_ingest.py](apps/ingest/tests/test_ingest.py)                                                                                                                                                                  | [0005](docs/adr/0005-ingest-pipeline.md)                                                                         |
| Pydantic                        | [provider model](packages/contracts/proxyloom_contracts/provider.py), [CloudEvent envelope](packages/contracts/proxyloom_contracts/cloudevent.py)                                         | [test_provider_contracts.py](packages/contracts/tests/test_provider_contracts.py), [test_hostile_record_cases.py](packages/contracts/tests/test_hostile_record_cases.py)                                            | [0002](docs/adr/0002-contracts-channel-and-versioning.md)                                                        |
| Apify Actor in a container      | [Actor](apps/actor/src/actor.ts), [Dockerfile](apps/actor/.actor/Dockerfile)                                                                                                              | [main.integration.spec.ts](apps/actor/src/main.integration.spec.ts), [apify-run.spec.ts](scripts/apify-run.spec.ts)                                                                                                 | [0004](docs/adr/0004-rotator-placement.md), [0009](docs/adr/0009-aws-and-apify-deploy.md)                        |
| Rotating HTTP proxy, rate limit | [forward proxy](apps/rotator/src/proxy-server.ts), [GCRA limiter](apps/rotator/src/rate-limit/gcra.ts)                                                                                    | [proxy-server.seam.spec.ts](apps/rotator/src/proxy-server.seam.spec.ts), [memory-store.spec.ts](apps/rotator/src/rate-limit/memory-store.spec.ts)                                                                   | [0003](docs/adr/0003-rotator-rate-limiting-breaker-and-placement.md), [0004](docs/adr/0004-rotator-placement.md) |
| Event-driven architecture       | [outbox drain](apps/normalizer/proxyloom_normalizer/outbox.py), [checked PutEvents](packages/runtime/proxyloom_runtime/eventbridge.py)                                                    | [test_pipeline.py](apps/normalizer/tests/integration/test_pipeline.py), [test_runtime.py](packages/runtime/tests/test_runtime.py)                                                                                   | [0005](docs/adr/0005-ingest-pipeline.md)                                                                         |
| OpenTelemetry                   | [Python telemetry](packages/runtime/proxyloom_runtime/telemetry.py), [Actor telemetry](apps/actor/src/telemetry.ts)                                                                       | [telemetry.spec.ts](apps/actor/src/telemetry.spec.ts), [test_runtime.py](packages/runtime/tests/test_runtime.py)                                                                                                    | [0008](docs/adr/0008-kubernetes-and-the-end-to-end-trace.md)                                                     |
| AWS Lambda                      | [normalizer handler](apps/normalizer/proxyloom_normalizer/handler.py), [ingest function](infra/cdk/lib/ingest-api.ts)                                                                     | [proxyloom-stack.spec.ts](infra/cdk/test/proxyloom-stack.spec.ts), [test_normalizer.py](apps/normalizer/tests/test_normalizer.py)                                                                                   | [0005](docs/adr/0005-ingest-pipeline.md), [0009](docs/adr/0009-aws-and-apify-deploy.md)                          |
| Kubernetes                      | [Deployment](deploy/helm/proxyloom/templates/rotator.yaml), [Service](deploy/helm/proxyloom/templates/common.yaml), [NetworkPolicies](deploy/helm/proxyloom/templates/networkpolicy.yaml) | [k8s-policy-check.spec.ts](scripts/k8s-policy-check.spec.ts), [k8s-smoke.sh](scripts/k8s-smoke.sh)                                                                                                                  | [0008](docs/adr/0008-kubernetes-and-the-end-to-end-trace.md)                                                     |
| Containers                      | [ingest image](apps/ingest/Dockerfile), [compose stack](compose.yaml)                                                                                                                     | [image-layout-check.sh](scripts/image-layout-check.sh), [workspace.spec.ts](apps/actor/src/workspace.spec.ts)                                                                                                       | [0005](docs/adr/0005-ingest-pipeline.md), [0008](docs/adr/0008-kubernetes-and-the-end-to-end-trace.md)           |
| Monorepo (Nx 24, pnpm 12, uv)   | [nx.json](nx.json), [pnpm workspace](pnpm-workspace.yaml), [uv workspace](pyproject.toml)                                                                                                 | [CI job `lint, typecheck, test, build`](.github/workflows/ci.yml), [main.integration.spec.ts](apps/actor/src/main.integration.spec.ts), [test_schema_examples.py](packages/contracts/tests/test_schema_examples.py) | [0001](docs/adr/0001-workspace-and-toolchain.md)                                                                 |
| Crawlee                         | [crawler](apps/actor/src/crawler.ts)                                                                                                                                                      | [crawler.seam.spec.ts](apps/actor/src/crawler.seam.spec.ts), [crawler.ema.seam.spec.ts](apps/actor/src/crawler.ema.seam.spec.ts)                                                                                    | [0004](docs/adr/0004-rotator-placement.md)                                                                       |
| AWS CDK                         | [stack](infra/cdk/lib/proxyloom-stack.ts), [app](infra/cdk/lib/proxyloom-app.ts)                                                                                                          | [proxyloom-stack.spec.ts](infra/cdk/test/proxyloom-stack.spec.ts), [execution-policy.spec.ts](infra/cdk/test/execution-policy.spec.ts)                                                                              | [0009](docs/adr/0009-aws-and-apify-deploy.md)                                                                    |
| EventBridge bridge to teleward  | [forward rule](infra/cdk/lib/proxyloom-stack.ts)                                                                                                                                          | [proxyloom-stack.spec.ts](infra/cdk/test/proxyloom-stack.spec.ts)                                                                                                                                                   | [0009](docs/adr/0009-aws-and-apify-deploy.md)                                                                    |
| Python normalizer               | [upsert](apps/normalizer/proxyloom_normalizer/upsert.py), [worker](apps/normalizer/proxyloom_normalizer/worker.py)                                                                        | [test_worker.py](apps/normalizer/tests/test_worker.py), [test_normalizer.py](apps/normalizer/tests/test_normalizer.py)                                                                                              | [0005](docs/adr/0005-ingest-pipeline.md)                                                                         |
| Contracts package               | [Python events](packages/contracts/proxyloom_contracts/events.py), [TypeScript schemas](packages/contracts/ts/src/index.ts)                                                               | [test_schema_examples.py](packages/contracts/tests/test_schema_examples.py), [index.spec.ts](packages/contracts/ts/src/index.spec.ts)                                                                               | [0002](docs/adr/0002-contracts-channel-and-versioning.md)                                                        |
| zod/mini validation             | [Actor input](apps/actor/src/input.ts), [CDK context](infra/cdk/lib/proxyloom-app.ts)                                                                                                     | [input.spec.ts](apps/actor/src/input.spec.ts)                                                                                                                                                                       | [0006](docs/adr/0006-ema-second-source.md)                                                                       |

### Owned by teleward

The other technologies of the project live in [teleward](https://github.com/espoem/teleward), with their own coverage matrix there: React, Redux Toolkit, redux-saga, React Router, TypeScript, MSE SourceBuffer, WebSockets, Server-Sent Events, the multi-camera video grid, Express, GraphQL, PostgreSQL, the FHIR telemedicine API, TanStack AI, React Hook Form, Zod (mini), SEO, Web Vitals, AWS ECS Express Mode and Clean Architecture.

## Accuracy evaluation

<!-- evidence:start -->

### Accuracy

Completeness is the share of the official file's keys that the normalized database holds. Field accuracy is the share of matched records whose value agrees with the official file, per field. Rejected rows are rows of the official file the parser refused; they are not among the keys. Freshness is the share of records crawled inside the run window. `n/a` means the denominator was zero. The rules are in [ADR 0007](docs/adr/0007-accuracy-evaluation.md).

#### Real run against the live NRPZS and EMA sites, 2026-12-09

Crawl: `pnpm dlx apify-cli@1.14.0 run --purge`. Evaluation: `python -c "from datetime import date; from proxyloom_accuracy_eval.handler import handler; handler({'run_id': f'real-{date.today()}'})"`. Environment: Darwin 25.6.0 arm64, Apple M1 Pro, 8 cores, Node v26.13.1; crawl through two tinyproxy upstreams, PostgreSQL 18.7 and floci 2.5.0 in Podman containers, loopback only. Run `real-2026-12-09`. Raw files: [crawl OUTPUT](docs/evidence/crawl-raw.json) and [accuracy.evaluated.v1 event](docs/evidence/accuracy-raw.json).

The Actor crawled one NRPZS district list (Brno-město, okres CZ0642) and one EMA EPAR page (Ozempic) through the rotator: 5 NRPZS and 1 EMA records were valid and reached the database through ingest and the normalizer. EMA matched its 1 official row with every field equal. None of the 5 NRPZS keys is in the official file of the same day (5 extra keys, 0 matched), so NRPZS field accuracy is n/a; completeness is low because 6 records were crawled, not because the crawl failed.

| Source | Requests ok | Requests failed | Records pushed | Records invalid |
| ------ | ----------- | --------------- | -------------- | --------------- |
| NRPZS  | 7           | 0               | 5              | 0               |
| EMA    | 1           | 0               | 1              | 0               |

| Source | Ground-truth keys | Rejected rows | Matched | Completeness | Field accuracy                                                                                                                                                                   | Freshness in run window |
| ------ | ----------------- | ------------- | ------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| NRPZS  | 41,190            | 9             | 0       | 0.0%         | address.district: n/a, address.municipality: n/a, address.postal_code: n/a, address.region: n/a, name: n/a, provider_type: n/a                                                   | 100.0% (5 of 5)         |
| EMA    | 2,243             | 524           | 1       | 0.0%         | active_substance: 100.0%, atc_code: 100.0%, authorisation_status: 100.0%, authorised_on: 100.0%, marketing_authorisation_holder: 100.0%, name: 100.0%, therapeutic_areas: 100.0% | 100.0% (1 of 1)         |

| Ground truth | File                                                                                                                           | Retrieved at                | Size    | SHA-256                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------- | ------- | ------------------------------------------------------------------------- |
| NRPZS        | <https://datanzis.uzis.gov.cz/data/NR-01-NRPZS/NR-01-06/Otevrena-data-NR-01-06-nrpzs-mista-poskytovani-zdravotnich-sluzeb.csv> | 2026-12-09T19:30:50.607177Z | 28.5 MB | `sha256:e13480083557c99add4ec5289dcefd372e5267a343cf466eddcf1143527600c0` |
| EMA          | <https://www.ema.europa.eu/en/documents/report/medicines-output-medicines-report_en.xlsx>                                      | 2026-12-09T19:30:51.338436Z | 0.9 MB  | `sha256:6410e345f6d08b5ea551e18a58b4a1707aa29852793951758ac476ccdde6c841` |

### Not measured

| Measure                    | Status                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| Ingest-to-upserted latency | not measured: it needs a kind or floci pipeline run with raw samples, and none was taken |
| Anything on AWS or Apify   | not measured: no deploy has run ([production runbook](docs/runbooks/production.md))      |

<!-- evidence:end -->

Refresh this block with the steps in [the local runbook](docs/runbooks/local.md) ("Refresh the evidence"). The numbers are data in [`docs/evidence/measurements.json`](docs/evidence/measurements.json); `node scripts/evidence.ts check` fails when this block differs from them.

## Sources and licences

proxyloom reuses public data and credits its publishers.

- **NRPZS**, the national register of healthcare providers of ÚZIS ČR (`Národní registr poskytovatelů zdravotních služeb`). The register and its open-data CSV are published under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Credit: ÚZIS ČR. proxyloom normalizes the records, so the data it stores and publishes is changed from the original. The accuracy evaluation downloads the official CSV from [datanzis.uzis.gov.cz](https://datanzis.uzis.gov.cz/data/NR-01-NRPZS/NR-01-06/Otevrena-data-NR-01-06-nrpzs-mista-poskytovani-zdravotnich-sluzeb.csv).
- **EMA**, the European Medicines Agency, for the EPAR pages and the human medicines report. The [EMA legal notice](https://www.ema.europa.eu/en/about-us/legal-notice) allows reproduction provided the source is acknowledged. Credit: European Medicines Agency.
- **Not used.** The NHS was excluded because its terms require a refresh within 7 days. The web pages of SÚKL restrict bulk downloading, so only its open data could be used.

Every stored record and every event carries a structured `acknowledgement` with the licence and the credit of its Source ([ADR 6](docs/adr/0006-ema-second-source.md)). The crawl follows each site's `robots.txt` and a per-host rate limit ([actor runbook](docs/runbooks/actor.md)).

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
- [Architecture decision records](docs/adr/README.md): the index of all ADRs.
- Runbooks: [local](docs/runbooks/local.md), [actor](docs/runbooks/actor.md), [rotator](docs/runbooks/rotator.md), [ingest](docs/runbooks/ingest.md), [Kubernetes](docs/runbooks/kubernetes.md), [production](docs/runbooks/production.md), [release](docs/runbooks/release.md) and [Renovate](docs/runbooks/renovate.md).
- [PRODUCT.md](PRODUCT.md) and [DESIGN.md](DESIGN.md).
