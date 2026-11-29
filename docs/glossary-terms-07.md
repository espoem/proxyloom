# Glossary terms from ticket 07

For the orchestrator to fold into GLOSSARY.md.

- **release-please**: the tool that opens release pull requests, versions the product, and creates tags and GitHub Releases from Conventional Commits.
- **Renovate**: the self-hosted dependency update bot that proposes upgrades through pull requests.
- **BuildKit secret**: a secret mounted only during a Docker build step, never stored as an image layer or environment variable.
- **SBOM (Software Bill of Materials)**: a machine-readable inventory of the components in a release image, here in CycloneDX JSON.
- **Build provenance**: a signed attestation describing how an artifact was built, verified with `gh attestation verify`.
- **CodeQL**: static analysis that scans TypeScript, Python and GitHub Actions workflows for security issues.
- **Trivy**: vulnerability and misconfiguration scanner used for the filesystem.
- **gitleaks**: secret scanner that detects credentials committed to the repository.
- **dependency review**: a pull-request check that blocks high-severity vulnerabilities and denied licences in changed dependencies.
