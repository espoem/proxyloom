# Glossary

The domain language of proxyloom. Code, APIs, events, and docs use these terms with these meanings. Terms are added by the slice that introduces them.

- **Source**: a public registry proxyloom collects from (NRPZS primary, EMA EPAR second), with its own licence, robots rules, and rate limit.
- **Upstream**: one egress proxy in the rotator's pool.
- **Retry-After**: the HTTP header (RFC 9110) a Source sends with `429` or `503` to say when to try again; the rotator honours it before its own backoff.
- **Contract**: a Pydantic model in `packages/contracts` and the JSON Schema and TypeScript types generated from it. The Pydantic model is the only source.
- **CloudEvent**: the CloudEvents 1.0 envelope every proxyloom event uses, with `dataschema` (versioned schema URL) and a `type` ending in a major version (`cz.espoem.proxyloom.provider.upserted.v1`).
- **Provider**: a healthcare organization or practitioner registered in NRPZS (identified by IČO) operating one or more Places of care.
- **Place of care**: a specific physical facility or service site operated by a Provider (`MistoPoskytovaniId` in NRPZS), carrying its own address, specialties, optional coordinates, and contacts.
- **IČO**: Czech 8-digit business registration number (`Identifikační číslo osoby`) assigned to a legal or natural person, validated with the ČSÚ modulo-11 check digit.
- **Natural key**: the deterministic cross-run entity identifier combining the Source with the record's own identifiers in that Source (`nrpzs:<ico>:<place_of_care_id>` for NRPZS Places of care), used for deduplication and upsert lookup.
- **Content hash**: a lowercase SHA-256 hex digest (`sha256:<64 hex chars>`) of the canonical normalized record payload; identical hashes cause the normalizer to skip unchanged reruns without emitting duplicate events.
- **Version (record)**: a monotonically increasing integer starting at `1` that increments each time a record's Content hash changes, giving every historical state an ordered sequence number.
- **provider.upserted**: the CloudEvent (`cz.espoem.proxyloom.provider.upserted.v1`) emitted by the proxyloom normalizer whenever a Provider Place of care is created or its Content hash changes, carrying the Natural key, record Version, Content hash, normalized ProviderRecord, and Source attribution (`CC BY 4.0`).
- **release-please**: the tool that opens release pull requests, versions the product, and creates tags and GitHub Releases from Conventional Commits.
- **Renovate**: the self-hosted dependency update bot that proposes upgrades through pull requests.
- **Build provenance**: a signed attestation describing how an artifact was built, verified with `gh attestation verify`.
- **CodeQL**: static analysis that scans TypeScript, Python and GitHub Actions workflows for security issues.
- **Trivy**: vulnerability and misconfiguration scanner used for the filesystem.
- **gitleaks**: secret scanner that detects credentials committed to the repository.
- **dependency review**: a pull-request check that blocks high-severity vulnerabilities and denied licences in changed dependencies.
