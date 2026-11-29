import { describe, expect, it } from 'vitest';
import { createRecordValidator } from './record-validator.js';

const validate = createRecordValidator();

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		ico: '00064165',
		place_of_care_id: '1001',
		name: 'Ordinace Hlavní',
		provider_type: 'Samostatná ordinace praktického lékaře',
		specialties: ['praktické lékařství'],
		care_forms: ['ambulantní péče'],
		address: {
			region: 'Hlavní město Praha',
			district: 'Hlavní město Praha',
			municipality: 'Praha',
			postal_code: '11000',
			country_code: 'CZ',
		},
		...overrides,
	};
}

const address = (overrides: Record<string, unknown>) => ({ ...(record()['address'] as object), ...overrides });

describe('createRecordValidator', () => {
	it.each([
		['a minimal record', record()],
		[
			'a record with every optional field',
			record({
				legal_name: 'MUDr. Jana Nováková s.r.o.',
				geo: { latitude: 50.1, longitude: 14.4 },
				contacts: { phone: '+420 222 111 333', email: 'a@example.test', website: 'https://example.test/' },
			}),
		],
		['an IČO written with leading zeros', record({ ico: '00064165' })],
		['a place-of-care id at the 64 character limit', record({ place_of_care_id: 'a'.repeat(64) })],
	])('accepts %s', (_name, candidate) => {
		expect(validate(candidate)).toMatchObject({ valid: true });
	});

	it.each([
		['an IČO with a bad checksum', record({ ico: '12345678' }), '/ico', 'checksum'],
		['the all-zero IČO', record({ ico: '00000000' }), '/ico', 'checksum'],
		['an IČO with a trailing newline', record({ ico: '00064165\n' }), '/ico', 'pattern'],
		['a seven digit IČO', record({ ico: '0006416' }), '/ico', 'pattern'],
		['a non-ASCII digit IČO', record({ ico: '٠٠٠٦٤١٦٥' }), '/ico', 'pattern'],
		['a whitespace-only name', record({ name: '   ' }), '/name', 'pattern'],
		['a name of only a no-break space', record({ name: ' ' }), '/name', 'pattern'],
		['an empty name', record({ name: '' }), '/name', 'minLength'],
		['a name with a C0 control', record({ name: 'Ordinace\x01' }), '/name', 'control-character'],
		['a name with a trailing newline', record({ name: 'Ordinace\n' }), '/name', 'control-character'],
		['a name with DEL', record({ name: 'Ordinace\x7f' }), '/name', 'control-character'],
		['a name with a C1 control', record({ name: 'Ordinace\x85' }), '/name', 'control-character'],
		[
			'a specialty with a C1 control',
			record({ specialties: ['kardiologie\x9f'] }),
			'/specialties/0',
			'control-character',
		],
		[
			'a street with a control',
			record({ address: address({ street: 'Hlavní\x00' }) }),
			'/address/street',
			'control-character',
		],
		['no specialties', record({ specialties: [] }), '/specialties', 'minItems'],
		[
			'a place-of-care id one over the limit',
			record({ place_of_care_id: 'a'.repeat(65) }),
			'/place_of_care_id',
			'maxLength',
		],
		['a place-of-care id with a slash', record({ place_of_care_id: '10/01' }), '/place_of_care_id', 'pattern'],
		[
			'a postal code with four digits',
			record({ address: address({ postal_code: '1100' }) }),
			'/address/postal_code',
			'pattern',
		],
		[
			'a postal code with a trailing newline',
			record({ address: address({ postal_code: '11000\n' }) }),
			'/address/postal_code',
			'pattern',
		],
		['a country other than CZ', record({ address: address({ country_code: 'SK' }) }), '/address/country_code', 'const'],
		['a latitude above 90', record({ geo: { latitude: 91, longitude: 14 } }), '/geo/latitude', 'maximum'],
		['a latitude of NaN', record({ geo: { latitude: Number.NaN, longitude: 14 } }), '/geo/latitude', 'type'],
		[
			'a longitude of Infinity',
			record({ geo: { latitude: 50, longitude: Number.POSITIVE_INFINITY } }),
			'/geo/longitude',
			'type',
		],
		['a website that is not a URL', record({ contacts: { website: 'not a url' } }), '/contacts/website', 'format'],
		['an email without a domain', record({ contacts: { email: 'a@b' } }), '/contacts/email', 'pattern'],
		[
			'a missing required field',
			(() => {
				const { name: _name, ...rest } = record();
				return rest;
			})(),
			'/',
			'required',
		],
		['a non-object', 'text', '/', 'type'],
	])('rejects %s', (_name, candidate, path, rule) => {
		expect(validate(candidate)).toMatchObject({ valid: false, issues: expect.arrayContaining([{ path, rule }]) });
	});

	it('reports the location and rule but never the rejected value', () => {
		const secret = 'hunter2-secret\x01';
		const result = validate(record({ name: secret, ico: '12345678' }));
		expect(result.valid).toBe(false);
		expect(JSON.stringify(result)).not.toContain('hunter2');
		expect(JSON.stringify(result)).not.toContain('12345678');
	});

	it('does not mutate the candidate', () => {
		const candidate = record();
		const before = structuredClone(candidate);
		validate(candidate);
		expect(candidate).toEqual(before);
	});

	it('validates 50k characters of hostile input in under 200 ms', () => {
		const started = performance.now();
		validate(record({ name: ' '.repeat(50_000), specialties: [' '.repeat(50_000)] }));
		validate(record({ name: `${'a'.repeat(50_000)}\x01` }));
		expect(performance.now() - started).toBeLessThan(200);
	});
});
