import { providerRecordV1Schema, type ProviderRecord } from '@espoem/proxyloom-contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import * as z from 'zod/mini';

/** A reason a record was rejected. It names the location and the rule, never the rejected value. */
export interface RecordIssue {
	readonly path: string;
	readonly rule: string;
}

export type RecordValidation =
	| { readonly valid: true; readonly record: ProviderRecord }
	| { readonly valid: false; readonly issues: readonly RecordIssue[] };

const MAX_ISSUES = 10;
// Matches the contract: the schema pattern allows http and https only.
const urlSchema = z.url({ protocol: /^https?$/ });

/**
 * IČO modulo-11 check, ported from `validate_ico` in `packages/contracts/proxyloom_contracts/types.py`:
 * the weights 8..2 apply to the first seven digits and the eighth digit is the check digit.
 */
function hasValidIcoChecksum(value: string): boolean {
	if (!/^[0-9]{8}$/.test(value)) {
		return false;
	}
	let weightedSum = 0;
	for (let index = 0; index < 7; index += 1) {
		weightedSum += Number(value[index]) * (8 - index);
	}
	const remainder = weightedSum % 11;
	const expectedCheck = remainder === 0 ? 1 : remainder === 1 ? 0 : 11 - remainder;
	return Number(value[7]) === expectedCheck;
}

/**
 * Validates scraped records against `provider.record.v1` from the `@espoem/proxyloom-contracts` workspace package.
 *
 * Ajv enforces the JSON Schema, which carries every rule the Pydantic model has: control characters and
 * whitespace-only strings (patterns), http(s)-only `website`, and the IČO modulo-11 checksum. JSON Schema cannot
 * express the checksum, so the schema declares it as `x-checksum: "ico-mod11"` and this validator implements the
 * keyword. A valid record comes back exactly as given, which is what Pydantic stores.
 */
export function createRecordValidator(): (candidate: unknown) => RecordValidation {
	const ajv = new Ajv2020({ allErrors: true, strict: true });
	ajv.addKeyword({
		keyword: 'x-checksum',
		type: 'string',
		errors: false,
		validate: (kind: string, value: string) => kind !== 'ico-mod11' || hasValidIcoChecksum(value),
	});
	// ajv-formats' last release is older than the 18-month rule in libraries.md, and the schema needs one format.
	ajv.addFormat('uri', (value) => z.safeParse(urlSchema, value).success);
	const validateSchema = ajv.compile<ProviderRecord>(providerRecordV1Schema);

	return (candidate) => {
		if (validateSchema(candidate)) {
			return { valid: true, record: candidate };
		}
		const issues = (validateSchema.errors ?? []).slice(0, MAX_ISSUES).map((error) => ({
			path: error.instancePath || '/',
			rule: error.keyword,
		}));
		return { valid: false, issues };
	};
}
