# Glossary

The domain language of proxyloom. Code, APIs, events, and docs use these terms with these meanings. Terms are added by the slice that introduces them.

- **Source**: a public registry proxyloom collects from (NRPZS primary, EMA EPAR second), with its own licence, robots rules, and rate limit.
- **Upstream**: one egress proxy in the rotator's pool.
- **Retry-After**: the HTTP header (RFC 9110) a Source sends with `429` or `503` to say when to try again; the rotator honours it before its own backoff.
- **Contract**: a Pydantic model in `packages/contracts` and the JSON Schema and TypeScript types generated from it. The Pydantic model is the only source.
- **CloudEvent**: the CloudEvents 1.0 envelope every proxyloom event uses, with `dataschema` (versioned schema URL) and a `type` ending in a major version (`cz.espoem.proxyloom.provider.upserted.v1`).
- **Provider**: a healthcare organization or practitioner registered in NRPZS (identified by IČO) operating one or more Places of care.
- **Place of care**: a specific physical facility or service site operated by a Provider (`MistoPoskytovaniId` in NRPZS), carrying its own address, specialties, optional coordinates, and contacts.
- **IČO (ico)**: Czech 8-digit business registration number (`Identifikační číslo osoby`) assigned to a legal or natural person, validated with the ČSÚ modulo-11 check digit.
- **Natural key**: the deterministic cross-run entity identifier combining the Source with the record's own identifiers in that Source (`nrpzs:<ico>:<place_of_care_id>` for NRPZS Places of care), used for deduplication and upsert lookup.
- **Content hash**: a lowercase SHA-256 hex digest (`sha256:<64 hex chars>`) of the canonical normalized record payload; identical hashes cause the normalizer to skip unchanged reruns without emitting duplicate events.
- **Version (record)**: a monotonically increasing integer starting at `1` that increments each time a record's Content hash changes, giving every historical state an ordered sequence number.
- **provider.upserted**: the CloudEvent (`cz.espoem.proxyloom.provider.upserted.v1`) emitted by the proxyloom normalizer whenever a Provider Place of care is created or its Content hash changes, carrying the Natural key, record Version, Content hash, normalized ProviderRecord, and Source attribution (`CC BY 4.0`).
- **Upstream pool**: the ordered set of Upstream egress proxies managed by the rotator, each tracked with a sanitized origin ID, an EWMA health score, and its own circuit breaker.
- **Rotation**: selecting the next eligible Upstream in round-robin order across non-open upstreams so egress traffic spreads evenly across healthy proxies.
- **GCRA**: Generic Cell Rate Algorithm (ITU-T I.371), a virtual-scheduling rate limiter that tracks one Theoretical Arrival Time (`TAT`) timestamp per host to enforce smooth request pacing and bounded bursts.
- **Emission interval**: the nominal spacing `T = period / rate` between conforming requests in GCRA (for example, `1000 ms` for `1/s`).
- **Burst tolerance**: the GCRA delay variation tolerance `τ = (burst - 1) * T` permitting a bounded number of back-to-back requests after an idle period before throttling begins.
- **Circuit state**: one of the three states of a per-upstream breaker — `closed` (healthy, traffic allowed), `open` (tripped after consecutive failures, traffic bypassed during cool-down), and `half-open` (cool-down elapsed, a single probe decides whether to close or reopen).
- **Backoff**: bounded retry delay applied after `429` or `503` responses — honouring `Retry-After` as a host-scoped pause when present, or falling back to full-jitter exponential backoff up to a configured max delay and attempt limit.
- **Destination policy**: the rotator's SSRF guard that refuses HTTP and `CONNECT` targets in loopback, link-local (`169.254.0.0/16`, `fe80::/10`, including cloud metadata), and unspecified address ranges with `403 application/problem+json` unless `ROTATOR_ALLOW_PRIVATE_TARGETS=true`.
- **Resolved addresses**: the addresses a target name resolves to, each checked by the destination policy (`checkResolvedAddresses`); the rotator resolves once and connects to the checked address so DNS rebinding cannot swap it.
- **Generation token (generation)**: the circuit breaker's state-epoch number returned by `acquire` and required by `recordSuccess`, `recordFailure` and `releaseProbe`, so a stale result from an earlier state is ignored.
- **Actor**: the Apify program in `apps/actor` that crawls a Source and pushes records to its dataset; it runs locally with `apify run` and on the Apify platform from the same code.
- **Dataset (pushData)**: the Apify (and Crawlee) append-only store where the Actor pushes one item per valid record; locally `storage/datasets/default`.
- **NRPZS**: the Czech national register of healthcare providers (`Národní registr poskytovatelů zdravotních služeb`, ÚZIS ČR), the primary Source, published under CC BY 4.0.
- **Fixture site**: the static look-alike of the NRPZS list and detail pages (and EMA EPAR pages) in `apps/actor/fixtures`, built on the live layout of the captures in `fixtures/live-2026-12-09`, served on loopback or the compose network so crawls and tests never touch the real Source.
- **Layout drift**: a page whose layout no longer matches its extractor: a list page that links no detail page, or a detail page missing a required field. The Actor logs a structured `Layout drift` warning, counts it in the `proxyloom.actor.layout_drift` metric, and fails the run when a list page yields no link.
- **robots.txt exclusion (skippedByRobots)**: a URL the Source's `robots.txt` disallows for the crawler; Crawlee skips it before any request and the Actor reports it in `skippedByRobots`.
- **In-process rotator (createRotatorProxyServer)**: the rotator started inside the Actor process on loopback and an ephemeral port, used identically locally and on Apify (ADR 4).
- **Record validator**: the Ajv `Ajv2020` check of each scraped record against `provider.record.v1` from `@espoem/proxyloom-contracts`, plus the IČO checksum and control-character rules the generated schema lacks; invalid records are counted and logged by path and rule, never by value.
- **release-please**: the tool that opens release pull requests, versions the product, and creates tags and GitHub Releases from Conventional Commits.
- **Renovate**: the self-hosted dependency update bot that proposes upgrades through pull requests.
- **Build provenance**: a signed attestation describing how an artifact was built, verified with `gh attestation verify`.
- **CodeQL**: static analysis that scans TypeScript, Python and GitHub Actions workflows for security issues.
- **Trivy**: vulnerability and misconfiguration scanner used for the filesystem.
- **gitleaks**: secret scanner that detects credentials committed to the repository.
- **dependency review**: a pull-request check that blocks high-severity vulnerabilities and denied licences in changed dependencies.

- **Ingest token**: the shared secret stored in SSM SecureString that authorizes calls to `/ingest`, compared in constant time.
- **Raw payload**: the original request body stored verbatim in S3 under a content-addressed key.
- **Content-addressed key (sha256)**: an S3 object key derived from the SHA-256 of the stored bytes (`raw/<sha256>.json`).
- **Normalizer**: the SQS-triggered Lambda that upserts provider records by natural key with content-hash idempotency and emits `provider.upserted`.
- **Version row (provider_versions)**: a row in `provider_versions` capturing one historical state of a provider Place of care.
- **Partial batch failure (reportBatchItemFailures)**: an SQS Lambda response listing only the messages that failed, so successful ones are not reprocessed.
- **Dead-letter queue (DLQ)**: the SQS queue that receives messages after `maxReceiveCount` (3) failed processing attempts.
- **Ordering key**: the pair (event `time`, event `id`) of the ingest CloudEvent, taken from the producer (the run's `crawled_at` and the record position, not any server clock); the normalizer applies an event only when its ordering key is strictly newer than the stored one.
- **Crawl time (crawled_at)**: the `crawled_at` the Actor stamps on a batch, shared by every record of one run.
- **Outbox**: the `outbox` table in which the normalizer writes `provider.upserted` events in the same transaction as the state change, and marks them sent after EventBridge accepts them.
- **Trusted proxy hops**: the number of reverse proxies whose `X-Forwarded-For` entry the ingest service believes; 0 ignores the header.

- **EMA**: the European Medicines Agency, the second Source. The Actor reads its EPAR pages; the EMA legal notice allows reproduction provided the source is acknowledged.
- **EPAR**: the European public assessment report page of one centrally authorised medicine on the EMA site, the page the Actor turns into one medicine record.
- **Product number**: the EMA identifier of a centrally authorised medicine, `EMEA/H/C/NNNNNN` (six digits, never all zeros). It is the natural key of a medicine, written `ema:<product number>`.
- **Medicine record**: the normalized `medicine.record.v1` record of one EPAR page; its upsert emits `medicine.upserted.v1`.
- **Source acknowledgement (acknowledgement)**: the structured `acknowledgement` (`source`, `licence`, `notice_url`, `credited_to`, each a fixed enum value) stored with every record and event, so a consumer can render the credit the Source's licence requires: the EMA legal notice for EMA, CC BY 4.0 for NRPZS.
- **Host limit (hostRates)**: the rotator's rate for one host name. NRPZS and EMA have entries of their own in `hostRates`, and an `emaStartUrl` without one is an input error.
- **Detail type**: the EventBridge `detail-type` of an event. It always equals the CloudEvent `type` (for example `cz.espoem.proxyloom.medicine.upserted.v1`), and consumers match on it.

- **Ground truth**: the official dataset a Source publishes (the NRPZS open-data CSV or the EMA medicines XLSX report), used as the reference for accuracy evaluation, never crawled as a web page.
- **Crawl finished (`crawl.finished.v1`)**: the event ingest publishes when the Actor says it delivered its last record; it starts the accuracy evaluation and carries the crawl id that names its result.
- **Accuracy evaluation (accuracy_eval)**: the job that runs after a crawl, compares the normalized database with both Ground-truth files by natural key and publishes `accuracy.evaluated.v1`.
- **Completeness**: the share of distinct Ground-truth keys present in the normalized database; `n/a` when the Ground truth has no keys.
- **Field accuracy**: for one compared field, the share of matched records whose normalized values agree; `n/a` when no records matched. Whitespace, case, diacritics and dates follow explicit per-field rules (ADR 0007).
- **Freshness**: the age distribution of `crawled_at` against the evaluation time, plus the share of records crawled inside the run window; buckets are disjoint and the share is `n/a` with no records.
- **Run window**: the configurable interval ending at the evaluation time (default 15 minutes) used as the first Freshness bucket.
  absent key (`completeness` and `within_run_window_share` are required, nullable fields in accuracy.evaluated.v1).
- **Ground-truth key**: the natural key of a Ground-truth row: IČO plus place-of-care ID for NRPZS, EMA product number for EMA. A duplicate keeps its first row and is counted separately.

- **Chart**: the Helm chart in `deploy/helm/proxyloom` that deploys ingest, the normalizer worker, the standalone rotator and the Actor CronJob to kind (ADR 8).
- **Local profile (values-local)**: the chart values that add PostgreSQL, floci, Valkey, a tinyproxy upstream and the fixture site, with throwaway dev Secrets; the **smoke profile** layers a short crawl and smaller resources on it.
- **Smoke**: `scripts/k8s-smoke.sh`: a unique kind cluster, the chart, one Actor Job and a check of the `provider.upserted` events, deleted on exit.
- **Policy matrix**: the list of client/server/port pairs the NetworkPolicies admit under default-deny; `scripts/k8s-policy-check.ts` fails on any missing or extra flow.
- **SQS worker (poll_once)**: `python -m proxyloom_normalizer.worker`, the normalizer's Lambda handler run in a poll loop outside Lambda.
- **Root span (traceId)**: the `crawl run` span the Actor starts; its trace id is what every later hop continues and what the run's `OUTPUT` reports as `traceId`.
- **Trace context**: the W3C `traceparent` carried on the ingest request header and, as a CloudEvents extension attribute, on `provider.record.ingested` and `provider.upserted`.
- **Consumer span (CONSUMER)**: the `CONSUMER` span the normalizer opens for one SQS message, parented on the event's `traceparent`.

## AWS and Apify deploy

- **Deploy window (ttl_hours)**: the time between the first pass of `deploy.yml` and the teardown that removes its stack. It lasts the deploy itself, `ttl_hours` counted from completion, and up to one hour until the next hourly teardown.
- **Armed**: the state in which the teardown can be trusted to run: its variable is set, its workflow is active and a run of its `teardown` job succeeded in the last three hours. `deploy.yml` creates nothing unless it is armed.
- **Boundary**: the managed policy `proxyloom-boundary`, which every IAM role of a stack carries and which caps what that role can ever do. It denies teleward's resources, except `events:PutEvents` on teleward's event buses.
- **Bridge**: the optional rule that forwards `provider.upserted` events to a teleward event bus (`forwardBusArn`). A deployment never needs it.
- **Ingest URL**: the Function URL of ingest-api. It has no AWS authentication; the service checks the bearer token.
- **Probe queue**: the SQS queue that receives a copy of every `provider.upserted` event, so the deploy smoke can see the normalizer's result.
- **Migration function (migrate)**: the Lambda in the VPC that applies the SQL migrations, because the database has no route from the GitHub runner.
- **Platform bundle**: the directory `apify push` uploads (`tmp/actor-platform`), with the dependencies under `vendor/` because the Apify CLI never uploads `node_modules`.
- **Teardown role**: `proxyloom-github-teardown`, the role the hourly workflow assumes. It deletes only resources tagged `project=proxyloom` or named `proxyloom-*`.

## Documentation and evidence

- **Evidence**: the dated numbers of the README, each with the commands and the environment that produced it, kept as data in `docs/evidence/measurements.json` and rendered into the README by `scripts/evidence.ts`.
- **Raw file (crawlRaw)**: a file a measurement command wrote (`crawl-raw.json`, `accuracy-raw.json`), committed as it was written so the README block can be re-derived and a hand-edited number is caught.
- **Real run (RawRun)**: an evidence run in which the Actor crawled the live Sources and the evaluation compared the result with the official files. When a live Source is unreachable or refuses, the run is a **fixture run**: it is labelled `fixture` and states the failure; no unlabelled fixture number goes into the README.
