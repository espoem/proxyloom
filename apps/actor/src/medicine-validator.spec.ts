import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMedicineValidator } from './record-validator.js';

interface Case {
	name: string;
	set: Record<string, unknown>;
	unset?: string[];
	valid: boolean;
}

// The same table Pydantic and python-jsonschema run in packages/contracts/tests/test_hostile_medicine_cases.py.
const TABLE = JSON.parse(
	readFileSync(
		join(import.meta.dirname, '..', '..', '..', 'packages', 'contracts', 'tests', 'hostile_medicine_cases.json'),
		'utf8',
	),
) as { base: Record<string, unknown>; cases: Case[] };

const validate = createMedicineValidator();

function locate(root: Record<string, unknown>, dotted: string): [Record<string, unknown>, string] {
	const keys = dotted.split('.');
	const leaf = keys.pop() as string;
	let node = root;
	for (const key of keys) {
		node = node[key] as Record<string, unknown>;
	}
	return [node, leaf];
}

function buildRecord(testCase: Case): Record<string, unknown> {
	const record = structuredClone(TABLE.base);
	for (const [dotted, value] of Object.entries(testCase.set)) {
		const [node, leaf] = locate(record, dotted);
		node[leaf] = value;
	}
	for (const dotted of testCase.unset ?? []) {
		const [node, leaf] = locate(record, dotted);
		delete node[leaf];
	}
	return record;
}

describe('createMedicineValidator against the shared hostile table', () => {
	it.each(TABLE.cases)('$name', (testCase) => {
		const record = buildRecord(testCase);
		const result = validate(record);
		// A valid record comes back exactly as given, which is what Pydantic stores.
		expect(result).toMatchObject(testCase.valid ? { valid: true, record } : { valid: false });
	});
});

describe('createMedicineValidator beyond the shared table', () => {
	it('names the product number rule by its location and keyword, never the value', () => {
		const result = validate({ ...TABLE.base, product_number: 'EMEA/H/C/000000' });
		expect(result).toMatchObject({ valid: false, issues: [{ path: '/product_number', rule: 'pattern' }] });
		expect(JSON.stringify(result)).not.toContain('000000');
	});

	it('rejects a non-object and an NRPZS record', () => {
		expect(validate('text')).toMatchObject({ valid: false });
		expect(validate({ ico: '00064165', place_of_care_id: '1' })).toMatchObject({ valid: false });
	});

	it('does not mutate the candidate', () => {
		const candidate = structuredClone(TABLE.base);
		validate(candidate);
		expect(candidate).toEqual(TABLE.base);
	});

	it('validates 50k characters of hostile input in under 200 ms', () => {
		const started = performance.now();
		validate({ ...TABLE.base, name: ' '.repeat(50_000), active_substance: ' '.repeat(50_000) });
		validate({ ...TABLE.base, name: `${'a'.repeat(50_000)}\x01` });
		validate({
			...TABLE.base,
			product_number: `EMEA/H/C/${'0'.repeat(50_000)}\n`,
			atc_code: `${'A'.repeat(50_000)}\n`,
		});
		validate({
			...TABLE.base,
			epar_url: `https://e.test/${'a'.repeat(50_000)}\n`,
			authorised_on: `${'1'.repeat(50_000)}\n`,
		});
		expect(performance.now() - started).toBeLessThan(200);
	});
});
