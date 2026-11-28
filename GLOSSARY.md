# Glossary

The domain language of proxyloom. Code, APIs, events, and docs use these terms with these meanings. Terms are added by the slice that introduces them.

- **Source**: a public registry proxyloom collects from (NRPZS primary, EMA EPAR second), with its own licence, robots rules, and rate limit.
- **Upstream**: one egress proxy in the rotator's pool.
- **Retry-After**: the HTTP header (RFC 9110) a Source sends with `429` or `503` to say when to try again; the rotator honours it before its own backoff.
- **Contract**: a Pydantic model in `libs/contracts` and the JSON Schema and TypeScript types generated from it. The Pydantic model is the only source.
- **CloudEvent**: the CloudEvents 1.0 envelope every proxyloom event uses, with `dataschema` (versioned schema URL) and a `type` ending in a major version (`cz.espoem.proxyloom.provider.upserted.v1`).
