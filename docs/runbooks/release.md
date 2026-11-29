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
