import { describe, expect, it } from 'vitest';
import { DEFAULT_HOST_RATES, parseActorInput } from './input.js';

describe('parseActorInput', () => {
	it('fills defaults for the optional fields', () => {
		expect(parseActorInput({ startUrl: 'http://fixture:8080/poskytovatele/' })).toEqual({
			startUrl: 'http://fixture:8080/poskytovatele/',
			maxRecords: 1_000,
			hostRates: DEFAULT_HOST_RATES,
		});
	});

	it.each([
		['a missing startUrl', {}],
		['a file: URL', { startUrl: 'file:///etc/passwd' }],
		['a javascript: URL', { startUrl: 'javascript:alert(1)' }],
		['a non-URL', { startUrl: 'nrpzs' }],
		['maxRecords of zero', { startUrl: 'https://nrpzs.uzis.cz/', maxRecords: 0 }],
		['a fractional maxRecords', { startUrl: 'https://nrpzs.uzis.cz/', maxRecords: 1.5 }],
		['maxRecords above the cap', { startUrl: 'https://nrpzs.uzis.cz/', maxRecords: 100_001 }],
		['an overlong hostRates', { startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'a'.repeat(501) }],
		['no input at all', undefined],
		['null input', null],
	])('rejects %s', (_name, raw) => {
		expect(() => parseActorInput(raw)).toThrow(RangeError);
	});

	it('does not echo the rejected value', () => {
		const error = (() => {
			try {
				return parseActorInput({ startUrl: 'ftp://user:secret@host/' });
			} catch (caught) {
				return caught;
			}
		})();
		expect(error).toBeInstanceOf(RangeError);
		expect((error as Error).message).not.toContain('secret');
	});
});
