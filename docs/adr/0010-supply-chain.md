# 10. Supply chain and release

- Status: accepted
- Date: 2026-11-29

## Context

Every merge to `main` must be releasable and traceable: versioned changelogs, automated upgrades, security scans on pull requests. proxyloom's releasable artifact is the contracts package (`@espoem/proxyloom-contracts`); the Apify Actor image is out of scope for this ticket and arrives with ticket 09. The setup mirrors teleward's ticket 07, adapted to proxyloom's Python and TypeScript workspace.

## Decision

- **release-please in manifest mode** (`.release-please-manifest.json`, `release-please-config.json`) versions the `contracts` component at `packages/contracts/ts`, tagging `contracts-v<version>`. It runs on push to `main` via `.github/workflows/release.yml` with least-privilege permissions per job. **No root `proxyloom` component is added**: proxyloom ships no single product artifact in this ticket, only the contracts package, and the Apify Actor has no released image yet (ticket 09). Adding a root component would invent a product version with nothing to attach it to. `issues: write` is granted to the release-please job so it can manage its `autorelease:` labels.
- **No container image build, provenance or SBOM in this ticket.** There is no image to build until ticket 09 adds the Apify Actor image; image build, provenance attestation and the SBOM are deliberately left out and will be added there.
- **Security workflow** (`.github/workflows/security.yml`) runs on pull requests and pushes to `main`/`mvp`: CodeQL (javascript-typescript, python and actions), dependency review (fail on high, deny the GPL-3.0 and AGPL-3.0 SPDX identifiers; it needs the repository's Dependency graph, and while that is off the job fails with HTTP 403 "Dependency review is not supported on this repository"), gitleaks via the mise-pinned CLI, and a Trivy filesystem scan (vuln + misconfig, HIGH/CRITICAL, fails the job, SARIF limited to those severities and uploaded to code scanning except on fork pull requests). Trivy runs at the version pinned in `mise.toml` (0.76.2). It is fork-safe: no secrets, and `security-events: write` only on SARIF-uploading jobs. There is no image scan job because there is no image.
- **Self-hosted Renovate** (`.github/workflows/renovate.yml`) runs on a schedule and `workflow_dispatch`, using `renovatebot/github-action` pinned by SHA with `RENOVATE_TOKEN`. Global options (`repositories`, `onboarding`, `requireConfig`, `secrets`) are `RENOVATE_*` variables in the workflow; `renovate.json5` holds repository options only. `repositories` is `espoem/proxyloom`. It covers npm (pnpm), pep621/uv (`pyproject.toml` and `uv.lock`), mise, and github-actions (SHA-pinned via `helpers:pinGitHubActionDigests`), and adds a `hostRules` entry for `npm.pkg.github.com` whose token comes from `RENOVATE_GITHUB_PACKAGES_TOKEN` (read:packages). The pnpm and Trivy pins that exist in two places are grouped into one pull request each. `@espoem/*` is scoped to that registry via the committed `.npmrc`.
- **mise pins** `trivy` (0.76.2) and `gitleaks` (8.30.1), the same versions as teleward, in `mise.toml`, with `mise.lock` regenerated for `linux-x64`, `linux-arm64`, `macos-arm64` and `macos-x64`.
- **Every third-party action** is pinned to a full commit SHA with a version comment.

## Consequences

- Cloning and installing still requires a classic PAT with `read:packages` (accepted in issue 26 / ADR 0002).
- The owner must create the `RENOVATE_GITHUB_PACKAGES_TOKEN` secret (classic PAT, `read:packages`) before Renovate can upgrade `@espoem/*`.
- `deny-licenses` is deprecated upstream. It stays because an allow-list would have to name every acceptable licence; replace it when the action removes the option.
- Release pull requests created with the default `GITHUB_TOKEN` trigger no CI. Set the optional `RELEASE_PLEASE_TOKEN` secret (a PAT or app token) if the default branch requires checks on them.
- When ticket 09 adds the Apify Actor image, extend this ADR (or a new one) with the image build, provenance and SBOM steps, reusing the teleward pattern.
