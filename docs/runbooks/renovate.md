# Renovate runbook

## Secrets the owner must create

- `RENOVATE_TOKEN`: a personal access token Renovate uses to open pull requests (already a repository secret). Classic scopes: `repo` and `workflow` (without `workflow`, Renovate cannot push updates to `.github/workflows/*`). A fine-grained token needs Contents, Pull requests, Issues and Workflows write, plus Metadata read, on this repository.
- `RENOVATE_GITHUB_PACKAGES_TOKEN`: a classic personal access token with only `read:packages`, used to read `@espoem/*` from `npm.pkg.github.com`. Create it under GitHub Settings -> Developer settings -> Personal access tokens (classic).

## Run manually

Trigger `.github/workflows/renovate.yml` from the Actions tab or:

```sh
gh workflow run renovate.yml
```

## Validate the config

```sh
npx --yes --package renovate@45.4.0 -- renovate-config-validator --strict
```

With no file argument the validator checks `renovate.json5` as repository configuration. Global options (`repositories`, `onboarding`, `requireConfig`, `secrets`) belong in the `RENOVATE_*` variables of `.github/workflows/renovate.yml`, not in that file. `repositories` is set to `espoem/proxyloom`.

The command must exit 0. Run it after every edit to `renovate.json5`.
