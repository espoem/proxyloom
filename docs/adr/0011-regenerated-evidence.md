# 11. Regenerated evidence

- Status: accepted
- Date: 2026-12-09

## Context

The README promises a measured answer to "how good is the crawl?". A number typed into Markdown by hand drifts from the measurement, loses its date and environment, and cannot be told apart from an invented one. [ADR 7](0007-accuracy-evaluation.md) built the evaluation and left the README empty until a real run existed.

This slice made that run on 2026-12-09. The Actor crawled the live NRPZS and EMA sites through the rotator, and the evaluation compared the result with the official NRPZS CSV and the EMA report.

The Actor pushed 0 records. Its extractors read the fixture layout (`data-part` and `data-misto-id` attributes, `a.detail` and `a.epar-link` links), and the live pages have none of them. The crawl fetched the start page of each Source (1 request each, both succeeded) and followed `robots.txt` and the per-host rates.

Finding that out took manual requests outside the Actor and the rotator, so no rate limit applied to them: 8 to `nrpzs.uzis.cz` and 2 to `www.ema.europa.eu` (`robots.txt`). Two pairs of NRPZS requests went out back to back. The Actor then ran against the live sites twice, and the evaluation downloaded the two official files twice.

## Decision

- **The numbers are data.** `docs/evidence/measurements.json` holds the run with its date, the commands that produced it and the environment. It points at two raw files that the commands wrote: `docs/evidence/crawl-raw.json` (the Actor's `OUTPUT` record, every field kept, `skippedByRobots` included) and `docs/evidence/accuracy-raw.json` (the `accuracy.evaluated.v1` event). A `zod/mini` schema rejects an entry without them.
- **`check` recomputes what it can.** It fails when the event's `run_date` is not the measured date, when matched and missing keys do not add up to the ground-truth keys, when completeness or the window share is not its counts divided, when the freshness buckets do not add up to the records, when a field share is not a whole number of matched keys, and when the crawl pushed records that the evaluated database does not hold. A field share cannot be recomputed from the event, which keeps no per-field counts.
- **A script renders the prose.** `node scripts/evidence.ts record <real|fixture>` stores a run from the files the commands wrote. The commands of the runbook are constants that a test finds in the runbook. `render` rewrites the Markdown between two markers in `README.md`, and `check` fails when the block is stale. `scripts/evidence.spec.ts` renders the committed data and fails when the README differs, so editing a number by hand fails CI. The script replaces `scripts/render_accuracy_table.py` and its text for "no run yet".
- **A real run is the evidence, a fixture run the labelled fallback.** When a live Source is unreachable or refuses the crawl, the refresh records the failure, crawls the fixture site and labels the run `fixture`. The data has a `kind` (`real` or `fixture`); a fixture run must carry the `failure` that caused it and a real run must not. The heading is rendered from the kind. ADR 7's rule against unlabelled fixture numbers stands. The fixture path has unit tests. No fixture run was made on 2026-12-09.
- **Zero is shown, not hidden.** The table lists requests, records pushed, ground-truth keys, matches and the `n/a` fields as measured. The note in the data says why they are zero.
- **Not measured.** The ingest-to-upserted latency: the kind smoke proves the pipeline runs but records no timing, and a timing needs raw samples from a dedicated run. Nothing ran on AWS or Apify, so no number is claimed for them.
- **The matrix is checked against code.** `scripts/docs-index.spec.ts` gives each row identifiers that must occur in at least one linked file and one linked test, matched in code only. TypeScript is printed without comments through the TypeScript compiler, Python is parsed and unparsed without comments and docstrings, and full-line `#` comments are dropped from YAML, Dockerfiles and shell. A linked ADR must name the technology. A mention in a comment fails. The glossary guard reads the same code text, so a document that repeats a term does not keep it alive.
- **Links are checked offline, against the git index.** `scripts/doc-links.ts` resolves every relative link and `#anchor` in the Markdown that git tracks or would add, with `markdown-it` and `github-slugger`. It compares paths with the index, not the file system, so a link with the wrong letter case fails on macOS as it does on Linux. External URLs are not fetched. Raw HTML links fail with their own reason. The script is a copy of `scripts/doc-links.ts` of [teleward](https://github.com/espoem/teleward) at commit c2f904d, unchanged. `evidence.ts` and the guards of `docs-index.spec.ts` follow the same design as teleward's ticket 26 and are written for this repository.

## Consequences

- A new measurement means running the commands of the runbook ("Refresh the evidence"), `node scripts/evidence.ts record`, then committing the changed JSON and the README together.
- Until the extractors read the live layout, a refresh shows 0 records. The live detail page labels its fields in `label` elements (`Název poskytovatele`, `IČO`, `ID záznamu`) instead of the fixture's attributes, so the extractors and their mapping to a Place of care record need their own decision. That is a separate ticket.
- The two ADRs that were numbered 0003 are now 0003 (rotator) and 0010 (supply chain). The index test fails on a gap or a duplicate.
- `markdown-it` and `github-slugger` are dev dependencies of `scripts`. [ADR 12](0012-apify-secret-input-schema.md) records the Apify schema change made in the same slice.
