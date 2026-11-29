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
- **Upstream pool**: the ordered set of Upstream egress proxies managed by the rotator, each tracked with a sanitized origin ID, an EWMA health score, and its own circuit breaker.
- **Rotation**: selecting the next eligible Upstream in round-robin order across non-open upstreams so egress traffic spreads evenly across healthy proxies.
- **GCRA**: Generic Cell Rate Algorithm (ITU-T I.371), a virtual-scheduling rate limiter that tracks one Theoretical Arrival Time (`TAT`) timestamp per host to enforce smooth request pacing and bounded bursts.
- **Emission interval**: the nominal spacing `T = period / rate` between conforming requests in GCRA (for example, `1000 ms` for `1/s`).
- **Burst tolerance**: the GCRA delay variation tolerance `τ = (burst - 1) * T` permitting a bounded number of back-to-back requests after an idle period before throttling begins.
- **Circuit breaker states**: the three states of a per-upstream breaker — `closed` (healthy, traffic allowed), `open` (tripped after consecutive failures, traffic bypassed during cool-down), and `half-open` (cool-down elapsed, a single probe decides whether to close or reopen).
- **Backoff**: bounded retry delay applied after `429` or `503` responses — honouring `Retry-After` as a host-scoped pause when present, or falling back to full-jitter exponential backoff up to a configured max delay and attempt limit.
- **Destination policy**: the rotator's SSRF guard that refuses HTTP and `CONNECT` targets in loopback, link-local (`169.254.0.0/16`, `fe80::/10`, including cloud metadata), and unspecified address ranges with `403 application/problem+json` unless `ROTATOR_ALLOW_PRIVATE_TARGETS=true`.
- **Resolved-address check**: the destination policy applied to every address a target name resolves to; the rotator resolves once and connects to the checked address so DNS rebinding cannot swap it.
- **Generation token**: the circuit breaker's state-epoch number returned by `acquire` and required by `recordSuccess`, `recordFailure` and `releaseProbe`, so a stale result from an earlier state is ignored.
- **Host bucket**: the GCRA state kept per target host, shared across all ports of that host.
- **release-please**: the tool that opens release pull requests, versions the product, and creates tags and GitHub Releases from Conventional Commits.
- **Renovate**: the self-hosted dependency update bot that proposes upgrades through pull requests.
- **Build provenance**: a signed attestation describing how an artifact was built, verified with `gh attestation verify`.
- **CodeQL**: static analysis that scans TypeScript, Python and GitHub Actions workflows for security issues.
- **Trivy**: vulnerability and misconfiguration scanner used for the filesystem.
- **gitleaks**: secret scanner that detects credentials committed to the repository.
- **dependency review**: a pull-request check that blocks high-severity vulnerabilities and denied licences in changed dependencies.
