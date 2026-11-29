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
		['a startUrl with a C0 control', { startUrl: 'https://nrpzs.uzis.cz/\u0001' }],
		['a startUrl with a C1 control', { startUrl: 'https://nrpzs.uzis.cz/\u0085' }],
		['a startUrl with a DEL', { startUrl: 'https://nrpzs.uzis.cz/\u007f' }],
		['a startUrl with a trailing newline', { startUrl: 'https://nrpzs.uzis.cz/\n' }],
		[
			'a hostRates host with a control character',
			{ startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'nrpzs\u0001.uzis.cz=1/s' },
		],
		['maxRecords of zero', { startUrl: 'https://nrpzs.uzis.cz/', maxRecords: 0 }],
		['a fractional maxRecords', { startUrl: 'https://nrpzs.uzis.cz/', maxRecords: 1.5 }],
		['maxRecords above the cap', { startUrl: 'https://nrpzs.uzis.cz/', maxRecords: 100_001 }],
		['a hostRates entry without a rate', { startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'nrpzs.uzis.cz' }],
		['a hostRates rate with an unknown unit', { startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'nrpzs.uzis.cz=1/d' }],
		['a hostRates entry with a port', { startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'nrpzs.uzis.cz:8443=1/s' }],
		[
			'a hostRates value with a control character',
			{ startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'nrpzs.uzis.cz=1/s\u0001' },
		],
		['a non-string hostRates', { startUrl: 'https://nrpzs.uzis.cz/', hostRates: 5 }],
		['an overlong hostRates', { startUrl: 'https://nrpzs.uzis.cz/', hostRates: 'a'.repeat(501) }],
		['no input at all', undefined],
		['null input', null],
	])('rejects %s', (_name, raw) => {
		expect(() => parseActorInput(raw)).toThrow(RangeError);
	});

	it('accepts several valid host rates', () => {
		const hostRates = 'nrpzs.uzis.cz=1/s,fixture=10/m:burst=3';
		expect(parseActorInput({ startUrl: 'https://nrpzs.uzis.cz/', hostRates }).hostRates).toBe(hostRates);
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
