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

## 2. Checks

```sh
pnpm check                      # nx run-many -t lint typecheck test build (TypeScript and Python)
pnpm affected                   # only the projects a change touches (base: main)
hk check --all                  # the linters CI runs
uv sync --all-packages --frozen --no-build   # proves every Python dependency installs from a wheel
```

## 3. Publishing token (maintainers only)

Reading `@espoem` packages from GitHub Packages needs a classic personal access token with `read:packages`. Store it in the Keychain as `github-packages-read`, then `cp mise.local.toml.example mise.local.toml && mise trust`.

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
