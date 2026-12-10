# 7. Accuracy evaluation

- Status: accepted
- Date: 2026-12-02

## Context

Stories 65 and 66 and seam 3 require a measured answer to "how good is the crawl?": after a run, compare the
normalized database with the official datasets (NRPZS open data, EMA medicines report), publish the numbers as an
event, and show them in the README. No real run has happened yet, so the README must not contain invented numbers
(issue 07 Q9, slice 24 runs the first real evaluation).

The real NRPZS CSV was checked on 2026-12-02 with a 2 KiB range request (no full download, no crawl of the NRPZS
site): `Content-Type: text/csv`, 28,533,995 bytes, UTF-8 (no BOM), comma delimiter, CRLF line endings, quoted
fields. Its header names are `poskytovatel_ICO` and `ZZ_misto_poskytovani_ID` for the natural key (issue 11 gives
the URL and the CC BY 4.0 licence). The EMA report is an `.xlsx` (`Content-Type:
application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, 907,679 bytes): sheet `Medicine`, header at
row 9, shared strings, dates as `DD/MM/YYYY` text. Both formats are recorded as small excerpts in
`apps/accuracy_eval/tests/fixtures` with their licence notices; tests and CI never download the real files.

## Decision

- **New event, additive.** `accuracy.evaluated.data.v1` and `accuracy.evaluated.v1` are generated from new
  Pydantic models like every other contract (ADR 0002). The event type is
  `cz.espoem.proxyloom.accuracy.evaluated.v1`, its `dataschema` is built from the installed contracts version, and
  the EventBridge `DetailType` equals the CloudEvent `type` (ADR 0006). In a dev workspace the installed version is
  `0.0.0`, so a dev run emits `contracts-v0.0.0` even though release-please starts at `0.1.0` and no such release
  tag will exist; the first published run must come from an installed release. It carries the run id and date, the
  per-Source metrics, the retrieved file identity (URL, retrieval time, byte count, SHA-256) and each Source's
  structured acknowledgement. Publishing goes through `put_events_checked`; a failed PutEvents raises.
- **Natural keys.** NRPZS is `nrpzs:<IČO>:<place-of-care ID>` from `poskytovatel_ICO` and
  `ZZ_misto_poskytovani_ID`; EMA is `ema:<product number>` from `EMA product number`. Keys come from the same
  contract helpers the normalizer uses (`make_provider_natural_key` / `make_medicine_natural_key`), so a matched
  record is the same entity on both sides. The parser validates the place ID with the same
  `validate_place_of_care_id` helper as `PlaceOfCareId`: any 1–64 character ASCII alphanumeric/`_`/`-` value is
  accepted, including non-numeric, 16-digit and all-zero values. Only an all-zero IČO or product number is rejected.
  A semicolon-delimited or single-column CSV fails closed with a delimiter-specific error instead of a misleading
  "missing columns" message.
- **Completeness** is matched ground-truth keys / distinct ground-truth keys. With an empty ground truth it is
  `null` (`n/a`), never `NaN` or a division by zero. `completeness` and
  `freshness.within_run_window_share` are required keys with a nullable type: the producer always emits them so a
  consumer can tell n/a from a field the producer forgot. Freshness has the same rule for an empty database.
- **Field accuracy** is computed per field over matched keys only. A field agrees when both sides normalize to the
  same value; two absent values agree and one absent value disagrees. A value that fails normalization never
  agrees, even with another failed value. With no matched keys the metric is `null` (`n/a`). The rules are
  explicit and table-tested: whitespace collapse (including NBSP, CRLF, tabs), case folding and diacritic
  removal only for human-readable fields, upper-casing for codes, dates normalized to `YYYY-MM-DD` from
  `YYYY-MM-DD`, `DD.MM.YYYY`, `DD/MM/YYYY` and Excel serial numbers, and each therapeutic-area part stripped
  before casefolding. Two-digit years are refused. Dotted stored paths are read inline by the metric computation;
  there is no unused text rule and no pass-through extract wrapper.
- **Keys present on one side, duplicates.** Truth-only keys are `missing_keys`; database-only keys are
  `extra_keys`; neither enters field accuracy. The first row of a repeated key on each side wins. Every repeat after
  the first increments the counter: a key appearing three times increments `duplicate_ground_truth_keys` (or
  `duplicate_stored_keys`) by two. These are extra occurrences, not distinct duplicated keys, as the contract's
  description says. The normalizer's primary keys make stored duplicates impossible today; the count exists to
  detect a broken reader.
- **Freshness** uses `source_event_time` (the ingest `crawled_at`), not a server clock. A configurable window
  (default 15 minutes) ends at the evaluation time, and the Lambda input `run_at` must be an RFC 3339 aware
  datetime (the contract's `Rfc3339DateTime`). Buckets are disjoint and in order: inside the window, under one
  hour old, under one day old, older. The age used for the last three buckets is `max(0, run_at - crawled_at)`:
  clock skew puts a future `crawled_at` in `under_one_hour` instead of producing a negative age. There is no
  separate `clock_skew` field: the contract forbids extra fields, and clamping keeps the four buckets additive.
  The share inside the window is `records ? inside / records : null`.
- **Bounded memory, end to end.** Downloads use `httpx` streaming plus `stamina` retries; bytes are SHA-256-hashed
  as they arrive and spooled to disk above 1 MiB. The first spool is closed if the second fetch fails. The CSV is
  parsed with `csv.DictReader` over a `TextIOWrapper`; the XLSX with `zipfile` and `ElementTree.iterparse`, removing
  each consumed `<row>` from its parent before clearing it so the parsed root cannot accumulate one empty element
  per row (a 20,000-row generated sheet stays below 1 MiB of traced parse memory). The worksheet named `Medicine`
  is resolved through `xl/workbook.xml` and `xl/_rels/workbook.xml.rels`, not by sheet position; the authorisation
  date is optional and an absent or empty cell compares as absent on both sides. No dataframe library is added
  (libraries.md chooses the stdlib). Stored rows are read from Postgres by keyset pagination on the unique
  natural key: every query has `WHERE natural_key > %s ORDER BY natural_key LIMIT %s` with a page of 500 rows.
  pg8000 buffers a query's result before `fetchmany`, so a plain `SELECT` would defeat batching; the LIMIT, not
  `fetchmany`, is what bounds it. The truth side is built in one pass into `key -> tuple[Normalized, ...]` holding
  only the compared fields (six short strings per NRPZS key, seven per EMA key), never the raw parser dicts. The
  stored side is consumed in a single pass, comparing against that map and counting keys in a set; neither side is
  ever materialized with `list(...)`. With `tracemalloc`, a generated 300,000-row (28,388,999-byte) NRPZS CSV with
  six compared fields and realistic short values peaked at **307,013,514 bytes (292.8 MiB)** for 299,999 distinct
  keys; traced memory returned to 0.2 MiB afterwards. This is the expected peak of the comparison itself; the
  Lambda must be sized above it plus the parser, driver and runtime overhead (a 1 GiB configuration is the floor
  for a real run). This is a measured sizing input, not a constant-memory guarantee: both the truth map and the
  stored-key set grow with distinct keys. Setting that Lambda memory is part of deploy slice 24; this decision adds
  no infrastructure change. No bulk download or real CSV is used in tests or CI. Wrong content type, an oversized body,
  a redirect, a permanent 4xx or any other non-retryable error is refused; `stamina` retries only transport
  errors, stream errors, HTTP 429 and 5xx responses (the transient 503 remains covered by a test).
- **URL overrides.** The pinned defaults are public official URLs, but `NRPZS_GROUND_TRUTH_URL` and
  `EMA_GROUND_TRUTH_URL` are overridable: settings accept `https` only on `uzis.gov.cz`/`ema.europa.eu` or their
  subdomains and on the default port 443. Settings use the same clean-URL validator as the event, so a control
  character, whitespace, userinfo, an international or percent-encoded host and a trailing dot are refused at the
  boundary. `ALLOW_LOOPBACK_HTTP_FOR_TESTS=true` is the sole exception, permitting `http` on loopback for local
  fixtures; it is refused when `AWS_LAMBDA_FUNCTION_NAME` is set, so it cannot be enabled in a published run by a
  copied task definition. Hostile tables cover scheme, host-spoofing, userinfo, IDN, percent encoding, trailing
  dot, case and port cases.
- **Publish, then append.** `publish` is the authoritative side effect; the local JSONL append runs afterwards and
  is best-effort: an `OSError` is logged and the handler still returns the validated event. A failed append must
  not fail the invocation, because an async Lambda retry would publish the same event again. The default
  `result_path` is `/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl`, writable inside Lambda. The event id is
  deterministic per run (`accuracy:<run_id>`), and consumers deduplicate on it, so even a manual re-run cannot be
  mistaken for a second run.
- **Shared helpers.** `connect(database_url)`, `contracts_version()` and the telemetry bootstrap live in
  `packages/runtime`; the last one gives accuracy-eval the same tracer and forced flush the normalizer has.
  `GroundTruthFormatError`, the `ParseStats` counter and the one control-character pattern live in
  `ground_truth_format.py` and are imported by both parsers. The natural-key builders, place-ID validation and
  product-number validation come from `proxyloom_contracts`. The result-file default lives in
  `proxyloom_accuracy_eval.result`, imported by Settings. There is no duplicated driver wiring, version lookup,
  parser error class, natural key or result path.
- **Contract parity.** `Count` refuses booleans and numeric strings, `Ratio` reports an out-of-range or
  unrepresentable number as a validation error, and the `GroundTruthUrl` schema pattern refuses the control and
  whitespace characters that Pydantic and python-jsonschema refuse. Pydantic models, python-jsonschema and strict
  Ajv run one shared hostile table. `GroundTruthFile.url`'s pattern is a new v1 field, so tightening it is additive.
- **README table.** `scripts/evidence.ts` ([ADR 11](0011-regenerated-evidence.md)) reads the last valid line of the
  append-only JSONL written by a real evaluation, commits it as a raw file and replaces only a marked block in the
  README. A garbage or truncated final line falls back to the previous valid line. Fixture numbers are never
  committed to the README. The fixture event under `packages/contracts/examples` is a contract example, not a README
  result. (This was first `scripts/render_accuracy_table.py`, with a "No accuracy evaluation has run yet" text; the
  script and the text are gone.)
- **Seam.** The existing pipeline seam (Testcontainers, Postgres 18.7 and floci 2.5.0) now posts recorded crawl
  records at their crawl times, drains the ingest queue through the normalizer, runs accuracy-eval against the
  two fixture files served over loopback (with the test-only setting), and validates the emitted event through
  EventBridge → SQS with both the Pydantic model and the published JSON Schema. It asserts exact completeness,
  per-field accuracy, freshness buckets, file digests and licences. The crawl-through-rotator leg is proven by the
  Actor's own `main.integration.spec.ts` (tinyproxy → fixture site); the seam begins with that crawl's records
  because the Actor and the Python services are separate processes with a dataset boundary.

## Consequences

- [ADR 13](0013-accuracy-evaluation-after-each-crawl.md) deploys the evaluator and starts it after each crawl; the 1 GiB below is the size of its function.

- Publishing one event per run keeps the result consumable by teleward or a dashboard without a schema change.
  Unknown fields added in a later minor release remain acceptable to older consumers (ADR 0002). Consumers must
  deduplicate on the deterministic event id.
- `n/a` is a JSON `null`, so consumers must distinguish it from `0.0`; both are explicit in the contract and the
  README renderer. The two nullable metric keys are required, so an absent key is a contract violation, not an n/a.
- The additive `rejected_truth_rows` field per Source exposes rows the parser rejected and excluded from every
  count; it makes a reduced denominator visible in the event and README rather than only in the logs.
- The append-only result file is local to the running container and best-effort. Slice 24 must put it on durable
  storage if the README generator runs elsewhere; the contract and the event are independent of that storage
  choice. A missing or broken file never suppresses or duplicates a published event.
- The comparison holds about 293 MiB for a real-sized truth file, so the evaluation Lambda's memory setting and
  cost are driven by the number of distinct truth keys, not by the size of the stored database.
- `accuracy.evaluated.v1`'s new `GroundTruthFile.url` field is `http(s)`-only in Pydantic and carries a published
  schema pattern, so Ajv, python-jsonschema and Pydantic agree on ftp/javascript cases. Known gap: the shared Ajv
  `uri` format uses `z.url({ protocol: /^https?$/ })` while python-jsonschema's checker accepts any scheme with a
  netloc or path; agreement on older contracts' `uri` fields still depends on their own patterns, not on the
  checker. Tightening those published fields would not be additive, so the restriction was applied only to the new
  accuracy fields.
- The evaluator reads the normalizer's Postgres tables; it adds no migration and no new database table. The two
  apps remain independent wheels that share only the contracts and runtime packages.
- Rejected: pandas or polars (the two files need one comparison, not a dataframe); downloading the real files in
  tests or CI (the first real run belongs to slice 24); a hand-rolled retry (stamina is the pinned choice);
  a free-text licence string (the acknowledgement models are one-value enums); a `clock_skew` contract field
  (the buckets stay additive and the contract forbids extra fields).
