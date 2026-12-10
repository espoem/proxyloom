# Release runbook

## How a release happens

1. Merge a Conventional Commits pull request to `main`.
2. release-please opens (or updates) a release pull request for the `contracts` component with the new version and `CHANGELOG.md`.
3. Merging the release pull request creates the `contracts-v<version>` tag and GitHub Release.
4. `.github/workflows/release.yml` builds `contracts-ts`, packs the tarball, attaches SLSA build provenance, and publishes `@espoem/proxyloom-contracts` to GitHub Packages. The committed examples' `dataschema` URLs point at the new tag.

Release pull requests made with the default `GITHUB_TOKEN` do not trigger CI. If the default branch requires checks, create the optional `RELEASE_PLEASE_TOKEN` secret (a PAT or GitHub App token with `contents` and `pull requests` write access).

## Rebuild an existing tag

Run the workflow manually from the default branch (other branches are refused). The tag must match `contracts-v<major>.<minor>.<patch>` and exist:

```sh
gh workflow run release.yml -f tag=contracts-v0.1.0
```

or use the GitHub UI: Actions -> release -> Run workflow -> tag `contracts-v0.1.0`.

## Verify an attestation

```sh
gh attestation verify <tarball> --owner espoem
```

## Note on images

There is no container image in this ticket. The Apify Actor image, with multi-arch build, provenance and SBOM, arrives with ticket 09.

## Contracts 0.2.0 and the teleward examples pin

`release-please-config.json` carries `"release-as": "0.2.0"` for the contracts component, so the next release pull request proposes exactly `contracts-v0.2.0` (the medicine, acknowledgement, accuracy and crawl.finished contracts are all new since 0.1.0). Nobody edits the manifest or the package versions by hand. Nothing enforces the removal, so it is a step of publishing 0.2.0: **after the `contracts-v0.2.0` release is published, delete the `release-as` line in the next commit**, or the next release pull request would propose 0.2.0 again. Until then `contracts_version()` is 0.1.0, so new events carry `contracts-v0.1.0` dataschema URLs for schemas that tag does not hold yet.

`ci.yml` validates teleward's example events at the commit in `TELEWARD_EXAMPLES_SHA`. To bump it: `git ls-remote https://github.com/espoem/teleward refs/heads/mvp`, paste the SHA into `ci.yml`, and let the job run.
