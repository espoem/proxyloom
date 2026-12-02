import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	accuracyEvaluatedV1Schema,
	medicineRecordV1Schema,
	medicineUpsertedDataV1Schema,
	medicineUpsertedV1Schema,
	providerRecordV1Schema,
	providerUpsertedDataV1Schema,
	providerUpsertedV1Schema,
	type JsonSchema,
} from '@espoem/proxyloom-contracts';
import { describe, expect, it } from 'vitest';
import { createSchemaValidator } from './record-validator.js';

const CONTRACTS = join(import.meta.dirname, '..', '..', '..', 'packages', 'contracts');

interface Case {
	name: string;
	set: Record<string, unknown>;
	unset?: string[];
	valid: boolean;
}
interface Kind {
	example: string;
	schema: string;
}

// The same table Pydantic and python-jsonschema run in packages/contracts/tests/test_hostile_event_cases.py.
const TABLE = JSON.parse(readFileSync(join(CONTRACTS, 'tests', 'hostile_event_cases.json'), 'utf8')) as {
	kinds: Record<string, Kind>;
	cases: Case[];
};

const readEvent = (kind: string): Record<string, unknown> =>
	JSON.parse(readFileSync(join(CONTRACTS, TABLE.kinds[kind]?.example ?? ''), 'utf8')) as Record<string, unknown>;

function buildEvent(kind: string, testCase: Case): Record<string, unknown> {
	const other = Object.keys(TABLE.kinds).find((name) => name !== kind) ?? '';
	const event = readEvent(kind);
	const fill: Record<string, string> = {
		'{dataschema}': String(event['dataschema']),
		'{other_dataschema}': String(readEvent(other)['dataschema']),
	};
	for (const [key, raw] of Object.entries(testCase.set)) {
		event[key] =
			typeof raw === 'string' ? Object.entries(fill).reduce((text, [from, to]) => text.replaceAll(from, to), raw) : raw;
	}
	for (const key of testCase.unset ?? []) {
		delete event[key];
	}
	return event;
}

describe('every published schema compiles under strict Ajv', () => {
	it.each([
		['accuracy.evaluated.v1', accuracyEvaluatedV1Schema],
		['provider.record.v1', providerRecordV1Schema],
		['provider.upserted.data.v1', providerUpsertedDataV1Schema],
		['provider.upserted.v1', providerUpsertedV1Schema],
		['medicine.record.v1', medicineRecordV1Schema],
		['medicine.upserted.data.v1', medicineUpsertedDataV1Schema],
		['medicine.upserted.v1', medicineUpsertedV1Schema],
	] as [string, JsonSchema][])('%s', (_name, schema) => {
		expect(() => createSchemaValidator(schema)).not.toThrow();
	});
});

describe.each(Object.keys(TABLE.kinds))('%s.upserted.v1 against the shared hostile event table', (kind) => {
	const schema = JSON.parse(readFileSync(join(CONTRACTS, TABLE.kinds[kind]?.schema ?? ''), 'utf8')) as JsonSchema;
	const validate = createSchemaValidator(schema);
	it.each(TABLE.cases)('$name', (testCase) => {
		expect(validate(buildEvent(kind, testCase))).toMatchObject({ valid: testCase.valid });
	});
});

// The third validator: the same table the Pydantic and python-jsonschema tests read, but compiled by strict Ajv.
const ACCURACY_TABLE = JSON.parse(readFileSync(join(CONTRACTS, 'tests', 'hostile_accuracy_cases.json'), 'utf8')) as {
	example: string;
	schema: string;
	cases: Case[];
};

describe('accuracy.evaluated.v1 against the shared hostile table', () => {
	const schema = JSON.parse(readFileSync(join(CONTRACTS, ACCURACY_TABLE.schema), 'utf8')) as JsonSchema;
	const validate = createSchemaValidator(schema);
	const base = JSON.parse(readFileSync(join(CONTRACTS, ACCURACY_TABLE.example), 'utf8')) as Record<string, unknown>;

	it.each(ACCURACY_TABLE.cases)('$name', (testCase) => {
		const event = structuredClone(base);
		for (const [dotted, raw] of Object.entries(testCase.set)) {
			const parts = dotted.split('.');
			let node: Record<string, unknown> = event;
			for (const part of parts.slice(0, -1)) {
				node = node[part] as Record<string, unknown>;
			}
			node[parts.at(-1) ?? ''] = raw;
		}
		expect(validate(event)).toMatchObject({ valid: testCase.valid });
	});
});
