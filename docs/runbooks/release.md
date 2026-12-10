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

Contracts 0.2.0 was released as `contracts-v0.2.0` from a one-off `"release-as": "0.2.0"` in `release-please-config.json`, because the medicine, acknowledgement, accuracy and crawl.finished contracts are all new since 0.1.0. The line was deleted right after that release. From now on conventional commits pick the contract version again, with `bump-minor-pre-major`. Nobody edits the manifest or the package versions by hand. To force a specific version once more, add `release-as` again and delete it after that release.

`ci.yml` validates teleward's example events at the commit in `TELEWARD_EXAMPLES_SHA`. To bump it: `git ls-remote https://github.com/espoem/teleward refs/heads/mvp`, paste the SHA into `ci.yml`, and let the job run.
