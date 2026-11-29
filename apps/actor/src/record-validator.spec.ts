import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRecordValidator } from './record-validator.js';

interface Case {
	name: string;
	set: Record<string, unknown>;
	unset?: string[];
	valid: boolean;
}

// The same table Pydantic runs in packages/contracts/tests/test_hostile_record_cases.py.
const TABLE = JSON.parse(
	readFileSync(
		join(import.meta.dirname, '..', '..', '..', 'packages', 'contracts', 'tests', 'hostile_record_cases.json'),
		'utf8',
	),
) as { base: Record<string, unknown>; cases: Case[] };

const validate = createRecordValidator();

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

describe('createRecordValidator against the shared hostile table', () => {
	it.each(TABLE.cases)('$name', (testCase) => {
		const record = buildRecord(testCase);
		const result = validate(record);
		// A valid record comes back exactly as given, which is what Pydantic stores.
		expect(result).toMatchObject(testCase.valid ? { valid: true, record } : { valid: false });
	});
});

describe('createRecordValidator beyond the shared table', () => {
	it.each([
		['a latitude of NaN', { geo: { latitude: Number.NaN, longitude: 14 } }],
		['a longitude of Infinity', { geo: { latitude: 50, longitude: Number.POSITIVE_INFINITY } }],
	])('rejects %s (not representable in JSON)', (_name, patch) => {
		expect(validate({ ...TABLE.base, ...patch })).toMatchObject({ valid: false });
	});

	it('rejects a non-object', () => {
		expect(validate('text')).toMatchObject({ valid: false });
	});

	it('names the IČO checksum rule by its schema keyword', () => {
		const result = validate({ ...TABLE.base, ico: '12345678' });
		expect(result).toMatchObject({ valid: false, issues: [{ path: '/ico', rule: 'x-checksum' }] });
	});

	it('reports the location and rule but never the rejected value', () => {
		const result = validate({ ...TABLE.base, name: 'hunter2-secret\x01', ico: '12345678' });
		expect(result.valid).toBe(false);
		expect(JSON.stringify(result)).not.toContain('hunter2');
		expect(JSON.stringify(result)).not.toContain('12345678');
	});

	it('does not mutate the candidate', () => {
		const candidate = structuredClone(TABLE.base);
		validate(candidate);
		expect(candidate).toEqual(TABLE.base);
	});

	it('validates 50k characters of hostile input in under 200 ms', () => {
		const started = performance.now();
		validate({ ...TABLE.base, name: ' '.repeat(50_000), specialties: [' '.repeat(50_000)] });
		validate({ ...TABLE.base, name: `${'a'.repeat(50_000)}\x01` });
		validate({
			...TABLE.base,
			name: `${'a'.repeat(50_000)}\n`,
			contacts: { website: `https://e.test/${'a'.repeat(50_000)}\n` },
		});
		expect(performance.now() - started).toBeLessThan(200);
	});
});
