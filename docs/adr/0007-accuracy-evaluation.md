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
  `cz.espoem.proxyloom.accuracy.evaluated.v1`, its `dataschema` is tag-pinned to the contracts release (0.3.0),
  and the EventBridge `DetailType` equals the CloudEvent `type` (ADR 0006). It carries the run id and date, the
  per-Source metrics, the retrieved file identity (URL, retrieval time, byte count, SHA-256) and each Source's
  structured acknowledgement. Publishing goes through `put_events_checked`; a failed PutEvents raises.
- **Natural keys.** NRPZS is `nrpzs:<IČO>:<place-of-care ID>` from `poskytovatel_ICO` and
  `ZZ_misto_poskytovani_ID`; EMA is `ema:<product number>` from `EMA product number`. Keys come from the same
  contract helpers the normalizer uses, so a matched record is the same entity on both sides.
- **Completeness** is matched ground-truth keys / distinct ground-truth keys. With an empty ground truth it is
  `null` (`n/a`), never `NaN` or a division by zero.
- **Field accuracy** is computed per field over matched keys only. A field agrees when both sides normalize to
  the same value; two absent values agree and one absent value disagrees. A value that fails normalization never
  agrees, even with another failed value. With no matched keys the metric is `null` (`n/a`). The rules are
  explicit and table-tested: whitespace collapse (including NBSP, CRLF, tabs), case folding and diacritic
  removal only for human-readable fields, upper-casing for codes, and dates normalized to `YYYY-MM-DD` from
  `YYYY-MM-DD`, `DD.MM.YYYY`, `DD/MM/YYYY` and Excel serial numbers. Two-digit years are refused.
- **Keys present on one side, duplicates.** Truth-only keys are `missing_keys`; database-only keys are
  `extra_keys`; neither enters field accuracy. If a key repeats, the first row of that side wins and the repeat
  increments `duplicate_ground_truth_keys` or `duplicate_stored_keys`. The normalizer's primary keys make stored
  duplicates impossible today; the count exists to detect a broken reader.
- **Freshness** uses `source_event_time` (the ingest `crawled_at`), not a server clock. A configurable window
  (default 15 minutes) ends at the evaluation time. Buckets are disjoint and in order: inside the window, under
  one hour old, under one day old, older. The share inside the window is `records ? inside / records : null`.
- **Bounded memory.** Downloads use `httpx` streaming plus `stamina` retries; bytes are SHA-256-hashed as they
  arrive and spooled to disk above 1 MiB. The CSV is parsed with `csv.DictReader` over a `TextIOWrapper`; the
  XLSX with `zipfile` and `ElementTree.iterparse`, clearing each row. No dataframe library is added (libraries.md
  chooses the stdlib). A wrong content type, a response over `max_download_bytes`, a redirect (follow_redirects
  is off) or a malformed header is an error, not a silent empty result. Hostile-row tables cover short/wide rows,
  control characters, bad IČO checksums, all-zero and non-numeric ids, and bad EMA product numbers. Timing tests
  require untrusted scanners to handle 50,000 characters in under 200 ms.
- **README table.** `scripts/render_accuracy_table.py` reads the last line of the append-only JSONL written by a
  real evaluation and replaces only a marked block in the README. With no result it writes the explicit "No
  accuracy evaluation has run yet" text. Fixture numbers are never committed to the README; the first real run
  (deploy slice 24) fills it. The fixture event under `packages/contracts/examples` is a contract example, not a
  README result.
- **Seam.** The existing pipeline seam (Testcontainers, Postgres 18.7 and floci 2.5.0) now posts recorded crawl
  records at their crawl times, drains the ingest queue through the normalizer, runs accuracy-eval against the
  two fixture files served over loopback, and validates the emitted event through EventBridge → SQS with both the
  Pydantic model and the published JSON Schema. It asserts exact completeness, per-field accuracy, freshness
  buckets, file digests and licences. The crawl-through-rotator leg is proven by the Actor's own
  `main.integration.spec.ts` (tinyproxy → fixture site); the seam begins with that crawl's records because the
  Actor and the Python services are separate processes with a dataset boundary.

## Consequences

- Publishing one event per run keeps the result consumable by teleward or a dashboard without a schema change.
  Unknown fields added in a later minor release remain acceptable to older consumers (ADR 0002).
- `n/a` is a JSON `null`, so consumers must distinguish it from `0.0`; both are explicit in the contract and the
  README renderer.
- The append-only result file is local to the running container. Slice 24 must put it on durable storage if the
  README generator runs elsewhere; the contract and the event are independent of that storage choice.
- The evaluator reads the normalizer's Postgres tables; it adds no migration and no new database table. The two
  apps remain independent wheels that share only the contracts and runtime packages.
- Rejected: pandas or polars (the two files need one comparison, not a dataframe); downloading the real files in
  tests or CI (the first real run belongs to slice 24); a hand-rolled retry (stamina is the pinned choice);
  a free-text licence string (the acknowledgement models are one-value enums).
