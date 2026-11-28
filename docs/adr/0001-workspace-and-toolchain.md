# 1. Workspace and toolchain

- Status: accepted
- Date: 2026-11-28

## Context

proxyloom mixes TypeScript (the Apify Actor and the rotating proxy) and Python (the FastAPI ingest service, the normalizer Lambda, the accuracy evaluation, and the Pydantic contracts). Contributors and CI must run the same tool versions, and checks must run only for what a change touches, across both languages.

## Decision

- **Nx 24.1 on pnpm 12, with `@nxlv/python` 23.6 for Python projects.** One project graph covers both languages, and `nx affected` selects only the Python project after a Python edit. Python projects declare `lint` (ruff check and format check), `typecheck` (mypy strict with the Pydantic plugin), `test` (pytest), and `build` (`uv build`) in `project.json`; TypeScript projects get `typecheck` and `build` inferred from `tsconfig` and `test` from Vitest. Nx Cloud is off. Turborepo was rejected because it has no Python project graph, and teleward uses Nx too.
- **uv 0.13 workspace** at the root (`pyproject.toml`, `uv.lock`), one member per Python project, Python 3.15.2 from mise (`UV_PYTHON_DOWNLOADS=never`). Shared dev tools (ruff, mypy, pytest) live in the root `dev` group.
- **Wheels only.** CI runs `uv sync --all-packages --frozen --no-build`, which fails if any dependency would need a source build on CPython 3.15. watchfiles publishes no cp315 wheel, so no project depends on it and the FastAPI dev server runs without `--reload`.
- **TypeScript 7 `tsc` with the TypeScript 6 API side by side**, as in teleward: `typescript` resolves to `@typescript/typescript6@6.0.2` for Nx and Vitest, and `@typescript/native` resolves to `typescript@7.0.2`, whose `tsc` Nx runs ([nx.dev/docs/kb/typescript-7](https://nx.dev/docs/kb/typescript-7)).
- **mise pins every tool** (`mise.toml`, with `mise.lock` holding checksums for macOS and Linux on arm64 and x64). Telemetry stays off.
- **GitHub Packages.** The committed `.npmrc` maps `@espoem` to `npm.pkg.github.com` and holds no credentials; pnpm 12 ignores credentials there (GHSA-3qhv-2rgh-x77r). Tokens come from the `pnpm_config__auth` environment variable, which CI sets on the install step only and `mise.local.toml` fills locally from the Keychain.
- **Lint and format:** oxlint and oxfmt (TypeScript, JSON, CSS, Markdown), ruff (Python, tab indentation), markdownlint-cli2, actionlint, shellcheck, shfmt, taplo, yamlfmt, and hadolint, run by hk on pre-commit and by `hk check --all` in CI. commitlint enforces Conventional Commits.
- **CI** on `ubuntu-latest` with Docker, actions pinned by commit SHA, plus a floci probe job (SQS and RDS PostgreSQL 18.7).

## Consequences

- A Python dependency without a cp315 wheel fails CI at install time, before any test runs.
- `uv sync` needs `--all-packages` to install every member; the runbook and CI use it. Nx targets call `uv run --no-sync`, so parallel targets never re-sync the shared `.venv`; run `uv sync --all-packages` after changing dependencies.
