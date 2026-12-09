# 12. Apify secret input schema

- Status: accepted
- Date: 2026-12-09

## Context

The first `apify run` of the evidence slice (apify-cli 1.14.0, the version of the local runbook) failed with `Property schema.properties.ingestToken.minLength is not allowed`. The CLI validates the input schema with the JSON Schema of `@apify/json_schemas`, which forbids `minLength`, `maxLength` and `pattern` on a field that has `isSecret`. The schema of the Actor had all three on `ingestToken`.

## Decision

- `apps/actor/.actor/input_schema.json` keeps `isSecret: true` on `ingestToken` and drops the three constraints.
- `parseActorInput` (`zod/mini`) is the only check of the token: 16 to 512 visible ASCII characters. `apps/actor/src/input.spec.ts` tests that the schema carries no constraint on the secret, that six hostile tokens are refused and that a 32-character token is accepted.

## Consequences

- The deploy pins apify-cli 1.13.0 (`tools/apify/package.json`, run by `deploy.yml`); the local runbook runs 1.14.0 through `pnpm dlx`, outside that lockfile. `apify validate-schema` was run on 2026-12-09 on both versions against the schema before this change and the schema after it: 1.13.0 and 1.14.0 both reject the old one (exit 5, `ingestToken.minLength is not allowed` on 1.14.0) and accept the new one (exit 0). The claim therefore holds for the version that pushes.
- The Apify console no longer shows the limit. The field description still says "16 to 512 visible ASCII characters", and a bad token is refused when the run starts, not when the form is filled in.
- Whether `apify push` or the Apify platform accepts the schema is unverified. In the `apify-cli` 1.14.0 source the local validator (`readAndValidateInputSchema`) is called by `apify run`, `apify validate-schema` and type generation. No call from `apify push` was seen, but the search covered minified code only in part. No push was run, because this slice may not contact Apify. The first push of the deploy ([production runbook](../runbooks/production.md)) is the check.
