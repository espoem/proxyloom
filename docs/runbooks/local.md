# Local runbook

Everything here runs on macOS with Podman and on Linux with Podman or Docker. Commands that name `podman` work unchanged with `docker`.

## 1. Toolchain and dependencies

```sh
mise install                    # Node, pnpm, uv, Python 3.15, Docker Compose, hk, linters
pnpm install
uv sync --all-packages          # every Python workspace member
hk install --mise               # pre-commit (linters, formatters) and commit-msg (commitlint) hooks
```

If `mise install` fails on global tools from your own mise config (for example a `pipx:` tool whose dependency has no Python 3.15 wheel), that failure is outside this repository: check `mise ls --current` lists every tool from `mise.toml`, and set `MISE_EXEC_AUTO_INSTALL=0` so `mise exec` stops retrying the global ones.

## Quality gates

- `mise exec -- zizmor .github/workflows` — GitHub Actions security lint (template injection, permissions, persist-credentials, cache poisoning, unpinned images).
- `mise exec -- hk check --all` — all linters and formatters, including the zizmor step above.
- `mise exec -- pnpm nx run contracts-ts:package-check` — `publint --strict` and `attw --pack --profile esm-only` for the npm package.
- `mise exec -- pnpm nx run contracts:wheel-check` — builds the Python wheel and verifies `py.typed` and the schema JSON files are shipped, then smoke-imports `proxyloom_contracts` from a temp venv.

## 2. Checks

```sh
pnpm check                      # nx run-many -t lint typecheck test build (TypeScript and Python)
pnpm affected                   # only the projects a change touches (base: main)
hk check --all                  # the linters CI runs
uv sync --all-packages --frozen --no-build   # proves every Python dependency installs from a wheel
```

## 3. Contracts generation and release

Pydantic models in `packages/contracts/proxyloom_contracts/` are the only source of truth. After editing a model, regenerate the JSON Schemas and TypeScript package and verify there is no drift or schema breakage:

```sh
pnpm nx run contracts:generate
git diff --exit-code packages/contracts
pnpm nx run contracts:validate-examples
pnpm nx run-many -t lint typecheck test build -p contracts contracts-ts
```

Releases of `@espoem/proxyloom-contracts` are automated by `release-please` (`.github/workflows/release.yml`) on `main`:

1. Merge Conventional Commits touching `packages/contracts/ts` (or generated artifacts under `packages/contracts/ts`) into `main`.
2. `release-please` opens or updates a release PR that bumps `packages/contracts/ts/package.json`, `.release-please-manifest.json`, and `packages/contracts/ts/CHANGELOG.md` (`bump-minor-pre-major` while on `0.x`).
3. Merging that release PR creates the `contracts-v<version>` tag and GitHub Release, builds and packs `@espoem/proxyloom-contracts`, attaches a build provenance attestation via `actions/attest-build-provenance`, and publishes the tarball to `https://npm.pkg.github.com` using `GITHUB_TOKEN`.

### One-time owner step after the first publish

After `@espoem/proxyloom-contracts` is published to GitHub Packages for the first time, grant the `espoem/teleward` repository Actions read access so teleward CI can install it with `GITHUB_TOKEN`:

1. Open the `@espoem/proxyloom-contracts` package page under `github.com/espoem` → **Package settings**.
2. Under **Manage Actions access**, click **Add repository**, select `espoem/teleward`, and set the role to **Read**.

### Local read token

Reading `@espoem` packages from GitHub Packages locally needs a classic personal access token with `read:packages`. Store it in the Keychain as `github-packages-read`, then `cp mise.local.toml.example mise.local.toml && mise trust`.

## 4. floci probe

```sh
podman run -d --name floci -p 127.0.0.1:4566:4566 -p 127.0.0.1:7001-7010:7001-7010 -u root \
 --security-opt label=disable \
 -v /run/podman/podman.sock:/var/run/docker.sock docker.io/floci/floci:2.5.0
AWS_ENDPOINT_URL=http://localhost:4566 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
 AWS_DEFAULT_REGION=eu-north-1 scripts/floci-probe.sh
podman rm -f floci $(podman ps -aq --filter name=floci-aws)
```

Ports bind to loopback only. `/run/podman/podman.sock` is the rootful socket inside the Podman machine: run the machine rootful (`podman machine stop && podman machine set --rootful && podman machine start`), or on a rootless machine mount `$XDG_RUNTIME_DIR/podman/podman.sock` from inside the machine. With Docker, mount `/var/run/docker.sock`. The probe refuses to run unless `AWS_ENDPOINT_URL` is exactly `http://localhost:<port>` or `http://127.0.0.1:<port>`, passes that endpoint explicitly to every call so service-specific overrides cannot redirect it, and deletes what it created on any exit. Unset `AWS_PROFILE` if your shell sets one.

## 5. Kubernetes and the end-to-end trace

See `docs/runbooks/kubernetes.md`: validating the Helm chart, the kind smoke on Podman and Docker, and following one trace from a crawl to `provider.upserted`.

## 6. Accuracy evaluation

The evaluator reads the normalized Postgres state and downloads the two official files. Neither the real NRPZS CSV nor the EMA report is fetched in tests or CI: the recorded excerpts in `apps/accuracy_eval/tests/fixtures` (with their licence notices) are served over loopback. The numbers in the README come from a real run, refreshed with section 7.

```sh
mise exec -- pnpm nx run accuracy-eval:test
mise exec -- pnpm nx run contracts:validate-examples
DOCKER_HOST=unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}') TESTCONTAINERS_RYUK_DISABLED=true mise exec -- pnpm nx run normalizer:integration
```

In AWS the evaluation starts by itself after each crawl ([ADR 13](../adr/0013-accuracy-evaluation-after-each-crawl.md)); the command of this section stays for local runs. The seam test `apps/normalizer/tests/integration/test_accuracy_seam.py` posts one crawl through ingest on floci, checks that `crawl.finished.v1` reaches the delay queue, runs the two functions and finds the stored `accuracy/<crawl id>.json`; it is part of `mise exec -- pnpm nx run normalizer:integration`.

A real evaluation appends one JSON line per run to `RESULT_PATH` (default `/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl`, writable on Lambda); the append is best-effort, so a publish still succeeds when it fails. `scripts/evidence.ts record` reads the last valid line of that file (section 7). The evaluator's URLs, byte limit, timeout, retry count and run window are pinned in `proxyloom_accuracy_eval/settings.py`; override `NRPZS_GROUND_TRUTH_URL`, `EMA_GROUND_TRUTH_URL`, `MAX_DOWNLOAD_BYTES`, `DOWNLOAD_TIMEOUT_SECONDS`, `RETRY_ATTEMPTS` and `RUN_WINDOW_MINUTES` only for a local fixture run, never for a published result. URL overrides are host-allow-listed, https-only on port 443, and use the same clean-URL validator as the event; a loopback fixture needs `ALLOW_LOOPBACK_HTTP_FOR_TESTS=true`, which the integration seam sets in its own settings object. That switch is refused in Lambda. The integration command uses Testcontainers on the rootless Podman socket; on Docker set `DOCKER_HOST` to the Docker socket instead. Testcontainers maps floci to a free host port, so a service already listening on 4566, 4567 or 4577 does not block it.

## 7. Refresh the evidence

The accuracy block of `README.md` is rendered from `docs/evidence/measurements.json` and two raw files next to it (`crawl-raw.json`, the Actor's `OUTPUT`, and `accuracy-raw.json`, the `accuracy.evaluated.v1` event); see [ADR 11](../adr/0011-regenerated-evidence.md). A refresh crawls the two live Sources and is kept short: one per-district NRPZS list (the detail pages print no district, so the list must be filtered to one by its `okres` code) and one EPAR page of EMA (EMA has no list a crawler can read), at most 5 records, at most 8 NRPZS and 3 EMA page requests (`maxRequests`, retries included), `robots.txt` honoured by Crawlee, all traffic through the rotator, with `hostRates` of 1 request per second for `nrpzs.uzis.cz` and 10 per minute for `www.ema.europa.eu`. Those rates are not guaranteed to hold. The rotator counts CONNECT tunnels, not requests: one HTTPS tunnel carries several requests, so a burst inside a tunnel is not paced (live, 6 NRPZS pages arrived in 2.2 s under a 1/s limit, and EMA answered 429; gap G-30 in `teleward/.wayfinder/mvp/log/gaps.md`). The crawler's own pacing is what enforces the limit: it keeps the interval of the host's `hostRates` entry between two requests to the host, and the Actor's rotator retries nothing by default, so a 429 stops the crawl ([ADR 4](../adr/0004-rotator-placement.md), [ADR 14](../adr/0014-consume-npm-scrapers-remove-apify.md)). Keep `maxRequests` low, as in step 2, and do not repeat a refresh in a loop. It downloads the official NRPZS CSV (28.5 MB) and the EMA report (0.9 MB) once. It makes no AWS and no Apify call: the database and the event bus are local containers. Run it from the repository root.

1. Start the upstream pool, a database and an emulator, all on loopback. The PostgreSQL and floci containers have names of their own. The step needs host ports 5440 and 4599 free, and moves the two tinyproxy upstreams to 18881 and 18882 (the compose defaults 8881 and 8882 are defined in `compose.yaml`). Wait until the database accepts connections, then apply the migrations.

   ```sh
   export MISE_EXEC_AUTO_INSTALL=0
   TINYPROXY_1_PORT=18881 TINYPROXY_2_PORT=18882 mise exec -- podman compose up -d --wait tinyproxy-1 tinyproxy-2
   podman run -d --name evidence-postgres -p 127.0.0.1:5440:5432 \
     -e POSTGRES_USER=proxyloom -e POSTGRES_PASSWORD=proxyloom -e POSTGRES_DB=proxyloom \
     docker.io/library/postgres:18.7-alpine
   podman run -d --name evidence-floci -p 127.0.0.1:4599:4566 -u root --security-opt label=disable \
     -v /run/podman/podman.sock:/var/run/docker.sock docker.io/floci/floci:2.5.0
   until podman exec evidence-postgres pg_isready -U proxyloom; do sleep 1; done
   DATABASE_URL=postgresql://proxyloom:proxyloom@localhost:5440/proxyloom \
     mise exec -- uv run --no-sync python -m proxyloom_normalizer.migrate
   mkdir -p tmp/evidence
   AWS_ENDPOINT_URL=http://localhost:4599 INGEST_TOKEN=dev-ingest-token scripts/bootstrap-ingest.sh > tmp/evidence/ingest.env
   ```

2. Crawl. The records reach the database only through the ingest API and the normalizer, so start both first, then run the Actor with `ingestUrl` and `ingestToken` in its input. The input starts NRPZS at one per-district list (take the code of a district from the `okres` select of the NRPZS search form; the Actor refuses an NRPZS `startUrl` without a known one) and names one EPAR page of EMA in `emaEparUrls`. `maxRequests` is 8, which the Actor applies to each Source alone: NRPZS sends at most 8 requests (the list and up to 5 details need 6), and EMA's one EPAR URL needs 1 request and at most 3 with retries, inside the 3-request budget of a refresh. The Actor writes its summary to `OUTPUT`.

   ```sh
   set -a && . tmp/evidence/ingest.env && set +a
   export AWS_ENDPOINT_URL=http://localhost:4599 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=eu-north-1
   export DATABASE_URL=postgresql://proxyloom:proxyloom@localhost:5440/proxyloom
   (cd apps/ingest && exec mise exec -- uv run --no-sync uvicorn proxyloom_ingest.main:app --host 127.0.0.1 --port 8080 > ../../tmp/evidence/ingest.log 2>&1) &
   QUEUE_URL="${MAIN_QUEUE_URL}" mise exec -- uv run --no-sync python -m proxyloom_normalizer.worker > tmp/evidence/normalizer.log 2>&1 &
   curl --retry 10 --retry-connrefused --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:8080/health
   mise exec -- pnpm nx run actor:build
   cd apps/actor
   rm -rf storage
   mkdir -p storage/key_value_stores/default
   printf '%s\n' '{"startUrl":"https://nrpzs.uzis.cz/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&q=&kraj=&okres=CZ0642&obec=&ulice=&obvod=&smisto_typ=0&centrum=&obor=&forma=&druh=&Submit=Hledat","emaEparUrls":["https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic"],"maxRecords":5,"maxRequests":8,"hostRates":"nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1","ingestUrl":"http://127.0.0.1:8080","ingestToken":"dev-ingest-token"}' > storage/key_value_stores/default/INPUT.json
   ROTATOR_UPSTREAMS=http://127.0.0.1:18881,http://127.0.0.1:18882 APIFY_CLI_DISABLE_TELEMETRY=1 \
     mise exec -- pnpm dlx apify-cli@1.14.0 run --purge
   cat storage/key_value_stores/default/OUTPUT
   cd ../..
   ```

   Give the normalizer a few seconds to drain the queue (`tail tmp/evidence/normalizer.log`), then stop the two background services (`kill %1 %2`, or find them with `pgrep -f proxyloom_ingest.main` and `pgrep -f proxyloom_normalizer.worker`). A run that pushes 0 valid records has failed (the Actor exits 1): read the `Layout drift` lines in its log before anything else.

3. Evaluate against the official files. The run id is the day, so a second run on one day needs another id.

   ```sh
   mkdir -p tmp/evidence
   rm -f tmp/evidence/accuracy.evaluated.v1.jsonl
   RESULT_PATH=tmp/evidence/accuracy.evaluated.v1.jsonl \
   DATABASE_URL=postgresql://proxyloom:proxyloom@localhost:5440/proxyloom \
   AWS_ENDPOINT_URL=http://localhost:4599 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=eu-north-1 \
     mise exec -- uv run --no-sync python -c "from datetime import date; from proxyloom_accuracy_eval.handler import handler; handler({'run_id': f'real-{date.today()}'})"
   ```

4. Record the run, render the README block and check it. `NOTE` says what the numbers mean. Read the `OUTPUT` and the event first, then replace the text below with what they show: one line, none of `|`, a backtick, `<` or `>`, and not empty. The example only names the run; it does not describe an outcome.

   ```sh
   NOTE='The Actor crawled the live NRPZS and EMA sites through the rotator and the evaluation compared the result with the official files of the same day. Replace this with what the OUTPUT and the event show.'
   mise exec -- node scripts/evidence.ts record real \
     --crawl apps/actor/storage/key_value_stores/default/OUTPUT \
     --event tmp/evidence/accuracy.evaluated.v1.jsonl \
     --note "$NOTE"
   mise exec -- node scripts/evidence.ts render
   mise exec -- node scripts/evidence.ts check
   ```

   `record` copies the two raw files into `docs/evidence` (every field of the `OUTPUT` stays, `skippedByRobots` included), validates them with a `zod/mini` schema, takes the date from the event and the machine from the operating system, and writes the commands of steps 2 and 3 into the data. `check` exits 1 when the README block differs from what the data renders, when the event is not from the measured day, or when the crawl pushed records that the evaluated database does not hold. Commit the changed files together.

   If a live Source is unreachable or refuses the crawl, do not retry in a loop and do not invent a number. Crawl the fixture site instead (`compose.yaml`, `apps/actor/fixtures`) through the pipeline of the [ingest runbook](ingest.md), evaluate against the recorded excerpts in `apps/accuracy_eval/tests/fixtures` with the settings of section 6, and record with `record fixture ... --failure "$FAILURE"`, where `FAILURE` says which Source failed and how. The README then labels the run a fixture and shows the failure. The fixture path has unit tests and has not been run for the README: the live run of 2026-12-09 reached both Sources.

5. Remove the containers.

   ```sh
   podman rm -f evidence-postgres evidence-floci
   mise exec -- podman compose down -v
   ```

The link check runs with `mise exec -- node scripts/doc-links.ts`: every relative link and `#anchor` in the tracked Markdown must resolve against the git index.
