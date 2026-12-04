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

The evaluator reads the normalized Postgres state and downloads the two official files. Neither the real NRPZS CSV nor the EMA report is fetched in tests or CI: the recorded excerpts in `apps/accuracy_eval/tests/fixtures` (with their licence notices) are served over loopback. The first real run is deploy slice 24.

```sh
mise exec -- pnpm nx run accuracy-eval:test
mise exec -- pnpm nx run contracts:validate-examples
DOCKER_HOST=unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}') TESTCONTAINERS_RYUK_DISABLED=true mise exec -- pnpm nx run normalizer:integration
mise exec -- uv run python scripts/render_accuracy_table.py
```

The last command is safe before any real run: it prints and writes the explicit "No accuracy evaluation has run yet" block in `README.md`. A real evaluation appends one JSON line per run to `RESULT_PATH` (default `/tmp/accuracy-eval/accuracy.evaluated.v1.jsonl`, writable on Lambda); the append is best-effort, so a publish still succeeds when it fails. Render the latest valid line with `mise exec -- uv run python scripts/render_accuracy_table.py --event-file <path>`. The evaluator's URLs, byte limit, timeout, retry count and run window are pinned in `proxyloom_accuracy_eval/settings.py`; override `NRPZS_GROUND_TRUTH_URL`, `EMA_GROUND_TRUTH_URL`, `MAX_DOWNLOAD_BYTES`, `DOWNLOAD_TIMEOUT_SECONDS`, `RETRY_ATTEMPTS` and `RUN_WINDOW_MINUTES` only for a local fixture run, never for a published result. URL overrides are host-allow-listed, https-only on port 443, and use the same clean-URL validator as the event; a loopback fixture needs `ALLOW_LOOPBACK_HTTP_FOR_TESTS=true`, which the integration seam sets in its own settings object. That switch is refused in Lambda. The integration command uses Testcontainers on the rootless Podman socket; on Docker set `DOCKER_HOST` to the Docker socket instead. Testcontainers maps floci to a free host port, so a service already listening on 4566, 4567 or 4577 does not block it.
