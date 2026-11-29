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
// C0 controls, DEL and C1 controls (U+0080 to U+009F). One flat class, so it scans linearly.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point of this check
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const urlSchema = z.url();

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

/** Paths of every string in `value` that holds a control character. */
function pathsWithControlCharacters(value: unknown, path: string, found: string[]): void {
	if (typeof value === 'string') {
		if (CONTROL_CHARACTER.test(value)) {
			found.push(path);
		}
	} else if (Array.isArray(value)) {
		value.forEach((entry, index) => pathsWithControlCharacters(entry, `${path}/${index}`, found));
	} else if (value !== null && typeof value === 'object') {
		for (const [key, entry] of Object.entries(value)) {
			pathsWithControlCharacters(entry, `${path}/${key}`, found);
		}
	}
}

/**
 * Validates scraped records against `provider.record.v1` from the `@espoem/proxyloom-contracts` workspace package.
 *
 * Ajv enforces the JSON Schema. Two rules the Pydantic model has, or the contract checklist demands, are not in
 * the generated schema, so they run here as well: the IČO checksum (a Pydantic `AfterValidator`) and "no control
 * characters in any string". See ADR 0004 for the change request against `packages/contracts`.
 */
export function createRecordValidator(): (candidate: unknown) => RecordValidation {
	const ajv = new Ajv2020({ allErrors: true, strict: true });
	// ajv-formats' last release is older than the 18-month rule in libraries.md, and the schema needs one format.
	ajv.addFormat('uri', (value) => z.safeParse(urlSchema, value).success);
	const validateSchema = ajv.compile<ProviderRecord>(providerRecordV1Schema);

	return (candidate) => {
		const issues: RecordIssue[] = [];
		if (!validateSchema(candidate)) {
			for (const error of validateSchema.errors ?? []) {
				issues.push({ path: error.instancePath || '/', rule: error.keyword });
			}
			return { valid: false, issues: issues.slice(0, MAX_ISSUES) };
		}
		if (!hasValidIcoChecksum(candidate.ico)) {
			issues.push({ path: '/ico', rule: 'checksum' });
		}
		const controlPaths: string[] = [];
		pathsWithControlCharacters(candidate, '', controlPaths);
		for (const path of controlPaths) {
			issues.push({ path, rule: 'control-character' });
		}
		return issues.length > 0
			? { valid: false, issues: issues.slice(0, MAX_ISSUES) }
			: { valid: true, record: candidate };
	};
}
