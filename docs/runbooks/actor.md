# Actor runbook

How to run the Actor (NRPZS, and EMA as the second Source) locally against the tinyproxy pool and the fixture site, how to test it, and how to build its image. Commands naming `podman` work unchanged with `docker`. Run everything from the repository root unless a step says otherwise.

```sh
export MISE_EXEC_AUTO_INSTALL=0
```

## 1. Checks

```sh
mise exec -- pnpm nx run-many -t lint typecheck test build -p actor
```

`test` runs the unit tests (extraction against the pages captured from the live Sources on 2026-12-09 in `apps/actor/fixtures/live-2026-12-09` and against the fixture site, which has the live layout, both record validators' hostile-input tables, input and rotator start-up) and the seam tests, one for NRPZS and one for EMA next to it. The drift seam test feeds the crawler pages that are not what the extractor expects and checks the warning, the counter and the failed run; the pacing seam test checks the crawler's own request interval. The seam test crawls the fixture through the rotator and two in-process upstream proxies and asserts the dataset contents, that `robots.txt` was requested and the disallowed path never, that every request carried the upstream's `Via` header, and that the request spacing is at least the GCRA emission interval.

## 2. Start the local stack

`compose.yaml` runs two tinyproxy instances (`127.0.0.1:8881` and `127.0.0.1:8882`) and the fixture site (`127.0.0.1:8090`). The fixture serves two sites, picked by the host name: `fixture` is NRPZS and its second network alias `ema-fixture` is EMA, so the rotator limits them separately. The images are pinned by index digest. Override the ports with `TINYPROXY_1_PORT`, `TINYPROXY_2_PORT` and `FIXTURE_PORT`.

```sh
mise exec -- podman compose up -d --wait
curl -s -x http://127.0.0.1:8881 http://fixture:8080/robots.txt
```

The second command goes through tinyproxy to the fixture by its compose service name and prints the fixture's `robots.txt`, which disallows `/interni/`. The same server answers as EMA for the host `ema-fixture`:

```sh
curl -s -x http://127.0.0.1:8881 http://ema-fixture:8080/robots.txt
```

It prints the EMA `robots.txt`, which disallows `/en/internal/`.

## 3. Run the Actor with `apify run`

`apify-cli` runs through `pnpm dlx` at a pinned version, so there is no global install. `apify run` needs no Apify account locally. Build first, because the `start` script runs `dist/main.js`.

```sh
mise exec -- pnpm nx run actor:build
cd apps/actor
mkdir -p storage/key_value_stores/default
printf '%s\n' '{"startUrl":"http://fixture:8080/poskytovatele/","hostRates":"fixture=5/s","allowFastHostRates":true}' > storage/key_value_stores/default/INPUT.json
ROTATOR_UPSTREAMS=http://127.0.0.1:8881,http://127.0.0.1:8882 \
ROTATOR_ALLOW_PRIVATE_TARGETS=true \
APIFY_CLI_DISABLE_TELEMETRY=1 \
mise exec -- pnpm dlx apify-cli@1.14.0 run --purge
ls storage/datasets/default
cd ../..
```

The run ends with five records in `storage/datasets/default` and a summary in `storage/key_value_stores/default/OUTPUT`. Two fixture pages are invalid on purpose (a bad IČO checksum and a whitespace-only name). The log names their path and the failing rule and never the value, and they are counted in `recordsInvalid`.

Check what the fixture saw. Every crawler request, `robots.txt` included, carries `Via: 1.1 tinyproxy`, and the disallowed path is absent from the list of paths:

```sh
curl -s http://127.0.0.1:8090/__requests | grep -o '"via":"[^"]*"' | sort | uniq -c
curl -s http://127.0.0.1:8090/__requests | grep -o '"path":"[^"]*"' | sort | uniq -c
```

The compose health check also requests `/robots.txt` directly, so that path shows more hits than the crawler made, and those hits have no `Via` header.

### Crawl EMA as well

Add `emaStartUrl` to the input and the run crawls the EMA EPAR pages after NRPZS, as a second host with its own rate limit. `hostRates` must have an entry for the EMA host, or the input is refused before the rotator starts. The default rates (`nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1`) are for the real hosts; for the fixture name both aliases. With the stack from section 2 still up and `actor:build` done:

```sh
cd apps/actor
rm -rf storage
mkdir -p storage/key_value_stores/default
printf '%s\n' '{"startUrl":"http://fixture:8080/poskytovatele/","emaStartUrl":"http://ema-fixture:8080/en/medicines/human/EPAR/","hostRates":"fixture=5/s,ema-fixture=2/s","allowFastHostRates":true}' > storage/key_value_stores/default/INPUT.json
ROTATOR_UPSTREAMS=http://127.0.0.1:8881,http://127.0.0.1:8882 \
ROTATOR_ALLOW_PRIVATE_TARGETS=true \
APIFY_CLI_DISABLE_TELEMETRY=1 \
mise exec -- pnpm dlx apify-cli@1.14.0 run --purge
grep -l '"product_number"' storage/datasets/default/*.json | wc -l
grep -l '"ico"' storage/datasets/default/*.json | wc -l
cat storage/key_value_stores/default/OUTPUT
cd ../..
```

The two `grep` counts are `5` and `5`: the default dataset holds both Sources, and an EMA record has `product_number` where an NRPZS record has `ico`. Every EMA record carries its `acknowledgement` (the EMA legal notice and the credit to the European Medicines Agency) and the `epar_url` of its page. When `INGEST_URL` is set, the Actor sends `POST /ingest/finished` after the last record batch, and `OUTPUT` holds `ingest.crawlId` (a lowercase UUID, the name of the accuracy evaluation, also logged as `Crawl id <uuid>`) and `ingest.crawlFinished`. `OUTPUT` keeps the NRPZS counts at its top level and the EMA counts under `ema`. Two EPAR fixtures are invalid on purpose (an all-zero product number and an unknown status). The EMA `robots.txt` disallows `/en/internal/`, so the export link on the last list page is skipped and listed in `ema.skippedByRobots`. Check the requests per host and that nothing under `/en/internal/` was fetched:

```sh
curl -s http://127.0.0.1:8090/__requests | grep -o '"host":"[^":]*"' | sort | uniq -c
curl -s http://127.0.0.1:8090/__requests | grep -c '/en/internal/'
```

The first lists the host names the fixture was asked for: `fixture` and `ema-fixture` once per request of each crawl (10 each: `robots.txt`, two list pages and seven EPAR pages), and `127.0.0.1` for the compose health check. The second prints `0`.

### Environment

| Variable                        | Where                      | Purpose                                                                                                                                                  |
| ------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ROTATOR_UPSTREAMS`             | local                      | Comma-separated tinyproxy URLs. Wins over the `APIFY_PROXY_*` variables.                                                                                 |
| `ROTATOR_ALLOW_PRIVATE_TARGETS` | local                      | `true` for the compose fixture: the rotator passes the host name `fixture` to tinyproxy instead of resolving it on the host. Never set on Apify.         |
| `ROTATOR_ALLOW_DIRECT`          | local, optional            | `true` to crawl without an upstream. Without it the Actor refuses to start with an empty pool.                                                           |
| `ROTATOR_VALKEY_URL`            | optional                   | Valkey store for rate limits shared across replicas. In-memory otherwise.                                                                                |
| `APIFY_PROXY_HOSTNAME`          | Apify platform (set by it) | Upstream host of the in-platform Apify Proxy.                                                                                                            |
| `APIFY_PROXY_PORT`              | Apify platform (set by it) | Upstream port, default `8000`.                                                                                                                           |
| `APIFY_PROXY_PASSWORD`          | Apify platform (set by it) | Upstream password. Read from the environment only and never logged.                                                                                      |
| `APIFY_PROXY_USERNAME`          | `.actor/actor.json`        | `groups-RESIDENTIAL,country-CZ`: both Sources refuse the datacenter group. `apify push` sets it on the version; a change takes effect at the next build. |

Other `ROTATOR_*` variables are described in [the rotator runbook](rotator.md). `ROTATOR_RATE` is set from the input field `hostRates`.

## 4. Integration test

`actor:integration` starts two tinyproxy containers and the fixture site on a Testcontainers network, runs the built Actor as a child process (the way `apify run` does) and checks the dataset, the `OUTPUT` summary and the fixture's request log. It also covers the process lifecycle: exit code 1 on a failed start and on invalid input, the Apify `APIFY_PROXY_*` path with a password that must not appear in the output, and a drain on `SIGTERM` in the middle of a crawl. The container run also crawls EMA (`ema-fixture`) and checks its records, its own host requests and its `robots.txt` exclusion; a process test crawls both Sources with one upstream.

### On macOS with Podman

```sh
export DOCKER_HOST="unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')"
export TESTCONTAINERS_RYUK_DISABLED=true
mise exec -- pnpm nx run actor:integration
```

### On Linux or CI with Docker

```sh
mise exec -- pnpm nx run actor:integration
```

## 5. Build the Actor image

The Actor depends on two workspace packages, so the Docker build context is the output of `actor:bundle` (`pnpm deploy`, with the Linux musl and glibc native modules for x64 and arm64), not `apps/actor`.

```sh
mise exec -- pnpm nx run actor:bundle
podman build -t proxyloom-actor:local -f tmp/actor-bundle/.actor/Dockerfile tmp/actor-bundle
```

Run the image on the compose network against the same pool. The storage directory must be under your home directory on macOS, because the Podman machine does not share `/tmp`:

```sh
mkdir -p tmp/img-storage/key_value_stores/default
printf '%s\n' '{"startUrl":"http://fixture:8080/poskytovatele/","hostRates":"fixture=5/s","allowFastHostRates":true}' > tmp/img-storage/key_value_stores/default/INPUT.json
chmod -R 777 tmp/img-storage
podman run --rm \
  --network "$(basename "$PWD")_default" \
  -v "$PWD/tmp/img-storage:/usr/src/app/storage:z" \
  -e ROTATOR_UPSTREAMS=http://tinyproxy-1:8888,http://tinyproxy-2:8888 \
  -e ROTATOR_ALLOW_PRIVATE_TARGETS=true \
  localhost/proxyloom-actor:local
ls tmp/img-storage/datasets/default
```

On the Apify platform the same image takes `APIFY_PROXY_HOSTNAME`, `APIFY_PROXY_PORT` and `APIFY_PROXY_PASSWORD` from the run environment and needs no `ROTATOR_*` variable. The deploy workflow pushes it with the `apify-cli` pinned in the lockfile (job `apify-push`, no AWS credential) and runs it once on the platform (job `apify-run`); see [the production runbook](production.md) (`scripts/actor-platform-bundle.sh` builds what is pushed). To deliver records to a deployed ingest API, set `ingestUrl` (the Function URL; https, or http for localhost only) and `ingestToken` (a secret field) in the input.

The image runs as the unprivileged `myuser`, not root. Check it:

```sh
podman run --rm --entrypoint id localhost/proxyloom-actor:local
```

## 6. Exit codes

| Exit code | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0         | The crawl finished, or `SIGTERM` or `SIGINT` drained it. `OUTPUT` holds the counts.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 1         | Invalid input (including a malformed `hostRates`, a rate above 1 request per second, an NRPZS `startUrl` without a district, or a `startUrl` or `emaStartUrl` whose host has no rate), no usable upstream, a failed start, or a failed crawl for either Source: no page was fetched, no valid record, requests failed and nothing was pushed, over half of them failed, a Source answered 429, a list page linked no detail page, or too many detail pages missed required fields (section 8, Layout drift). |
| signal    | A signal in the first milliseconds, before Node has run `main.js`. Nothing was started, so nothing needs draining.                                                                                                                                                                                                                                                                                                                                                                                           |

## 7. Stop the stack

```sh
mise exec -- podman compose down -v
```

## 8. Run against the live Sources

The live NRPZS and EMA sites are public registries; keep a run small and slow. The Actor sends its own user agent, honours `robots.txt` and goes through the rotator. **The crawler's own interval is what enforces the host limit**: the Actor sets the crawler's minimum time between two requests to a host from that host's `hostRates` entry (`1/s` is one request a second, `10/m` one every six seconds). The rotator alone does not hold the limit over HTTPS, because it sees one request per tunnel and a tunnel carries several (tracked as G-30). A Source that answers 429 is not asked again: the crawler stops and the run fails (`rateLimited` in `OUTPUT`). The Actor's rotator retries nothing by default (`ROTATOR_BACKOFF_MAX_ATTEMPTS` defaults to `0` there), so a 429 reaches the crawler at once; an operator who raises it lets the rotator ask the Source again before the crawler sees the 429. A 429 from one Source ends the run: the Sources after it (EMA after NRPZS) are not crawled. `hostRates` must have an entry for the host of `startUrl` as well as for the EMA host, or the input is refused: a host with no entry would run unpaced. `maxRequests` caps the page requests the Actor sends to each Source, retries included (a failing page is asked up to 3 times and every ask counts), `robots.txt` not counted; it defaults to 50, and `maxRecords` bounds the records. Both stop the crawl, so a Source in an outage is not asked more often than one that answers. The Actor refuses a `hostRates` entry that asks for more than one request per second to a host unless `allowFastHostRates` is `true` (set it only for your own site or the local fixture). A page larger than 2 MiB is refused, a response that redirects to another origin is not read (it counts as a failed request, and the one request to the Source is all that is sent), and the body is decoded with the charset the response declares. A list page that links no detail page stops the crawl at once, so a changed layout does not walk the pager.

**NRPZS starts at a per-district list, and the Actor enforces it.** On `nrpzs.uzis.cz` the input is refused unless `startUrl` has an `okres` parameter that is one of the 77 district codes (so is `ACTOR_START_URL` of the platform deploy, checked by `deploy.yml` and `scripts/apify-run.ts`). The detail page prints no region and no district, which `provider.record.v1` requires. The search lists a district's providers at a stable URL, and its page echoes the district as the selected `okres` option, which the Actor carries into each record as `address.district`. The region comes from a committed table of the 77 districts, `apps/actor/src/nrpzs-districts.ts` (CZ-LAU1 codes, CZ-NUTS 3 regions; tested against the search form). Take the code of a district from the `okres` select of the search form (for example `CZ0642`, Brno-město):

```text
https://nrpzs.uzis.cz/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&q=&kraj=&okres=CZ0642&obec=&ulice=&obvod=&smisto_typ=0&centrum=&obor=&forma=&druh=&Submit=Hledat
```

A free-text search (`q=ordinace`) selects no district, so its records lack both fields and fail validation; the `Layout drift` warning names them.

**EMA has no list a crawler can read**: `/en/medicines/human/EPAR` is a 404 and the medicines search answers 403 "Disallowed by robots.txt". Name the EPAR pages in `emaEparUrls`. The EMA list selectors (`emaStartUrl` crawls: the EPAR links and the `a[rel="next"]` pager arrow) are **unverified against the live site**: they are tested on the fixture site only. The NRPZS pager arrow (`ul.pagination li.arrow a`) was captured on the first page only; on later pages a "previous" arrow may match too, which is harmless because Crawlee queues each URL once.

**A website the register links without a scheme** (`//www.example.cz`, seen on the live site) takes the scheme of the page it is on, as a browser resolves it, so `https://www.example.cz` from NRPZS. A bare host name (`www.example.cz`) gets `http://`. Any other shape is kept as written and the record is rejected, never repaired by guessing.

With the compose upstream pool from section 2 up (`podman compose up -d --wait tinyproxy-1 tinyproxy-2`) and `actor:build` done:

```sh
cd apps/actor
rm -rf storage
mkdir -p storage/key_value_stores/default
printf '%s\n' '{"startUrl":"https://nrpzs.uzis.cz/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&q=&kraj=&okres=CZ0642&obec=&ulice=&obvod=&smisto_typ=0&centrum=&obor=&forma=&druh=&Submit=Hledat","emaEparUrls":["https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic"],"maxRecords":5,"maxRequests":6,"hostRates":"nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1"}' > storage/key_value_stores/default/INPUT.json
ROTATOR_UPSTREAMS=http://127.0.0.1:8881,http://127.0.0.1:8882 APIFY_CLI_DISABLE_TELEMETRY=1 \
mise exec -- pnpm dlx apify-cli@1.14.0 run --purge
cat storage/key_value_stores/default/OUTPUT
cd ../..
```

To forward the records, add `"ingestUrl"` and `"ingestToken"` to the input and run the ingest service and the normalizer from the [ingest runbook](ingest.md).

### Layout drift

A page that no longer matches its extractor is not skipped silently. The Actor logs `Layout drift` with the Source, the page kind, the path and the names of the missing fields (never their values), adds 1 to the `proxyloom.actor.layout_drift` metric (attributes `source` and `page`), and reports `emptyListPages` and `driftedDetailPages` in `OUTPUT`. The run exits 1 when a list page links no detail page, when no detail page had its required fields, and when more than half of the detail pages read missed required fields. A run fails when any Source yields no valid record, when fewer than 5 detail pages were read and any of them missed required fields, and when from 5 pages on more than 20% did (1 of 5 passes, 2 of 5 fails; 199 of 999 passes, 200 fails). Below that threshold the run exits 0 with `Finished (partial layout drift: N of M detail pages ...)` in the status message. Where the Actor runs, read the drift in `OUTPUT` (`driftedDetailPages`, `emptyListPages`), the status message and the `Layout drift` log lines. The `proxyloom.actor.layout_drift` metric exists only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (the Helm path); on Apify there is no collector, so do not rely on it there. A detail page that lacks an optional field (`care_forms`, `geo`, `contacts`, `legal_name` for NRPZS; `therapeutic_areas`, `atc_code`, `authorised_on` for EMA) logs `Layout drift in optional fields` with the field names, and is neither counted nor failed: a provider with no website is normal, a field missing on every page is not.

## Rootless Podman notes

- **Compose provider.** `mise.toml` sets `PODMAN_COMPOSE_PROVIDER=docker-compose`, so run `podman compose` through `mise exec --` and it uses the pinned Docker Compose 5.8.1, the same implementation CI uses. `compose.yaml` works with plain `docker compose` too.
- **Loopback only.** Every published port binds `127.0.0.1`. tinyproxy's default policy allows any client, so never publish it on another interface.
- **Ports in use.** If `8881`, `8882` or `8090` is taken, set `TINYPROXY_1_PORT`, `TINYPROXY_2_PORT` or `FIXTURE_PORT`, and pass the same ports in `ROTATOR_UPSTREAMS`.
- **Bind mounts.** The fixture container mounts `apps/actor/fixtures` read-only. On macOS the Podman machine shares only `$HOME`, so keep the checkout and any mounted storage there. On Linux hosts with SELinux add `:z` to the volume.
- **Testcontainers.** Point `DOCKER_HOST` at the Podman machine socket and set `TESTCONTAINERS_RYUK_DISABLED=true`, as in the rotator runbook. The tests stop the containers and the network themselves.
- **Container-to-container names.** Only containers on the compose (or Testcontainers) network resolve `fixture` and `tinyproxy-N`. The host cannot, which is why the crawl reaches the fixture through tinyproxy.
