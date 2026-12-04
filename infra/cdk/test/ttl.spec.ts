import { describe, expect, it } from 'vitest';
import { expiresAtOf } from '../../../scripts/aws-teardown-core.ts';
import { EXPIRES_AT_TAG, expiresAt, MAX_TTL_HOURS } from '../lib/ttl.ts';

describe('expiresAt', () => {
	const now = new Date('2026-12-04T10:15:30.123Z');

	it.each([
		['1', '2026-12-04T11:15:30Z'],
		['4', '2026-12-04T14:15:30Z'],
	])('adds %s hours in UTC with seconds precision', (hours, expected) => {
		expect(expiresAt(now, hours)).toBe(expected);
		// The one contract: the teardown reads back exactly the instant the stack wrote.
		expect(expiresAtOf({ tags: { [EXPIRES_AT_TAG]: expected } })?.toISOString()).toBe(new Date(expected).toISOString());
	});

	it('adds the grace of a deploy that is still running, and none for the last pass', () => {
		expect(expiresAt(now, '1', '3')).toBe('2026-12-04T14:15:30Z');
		expect(expiresAt(now, '1', '0')).toBe(expiresAt(now, '1'));
	});

	it.each(['4', '-1', '01', '', '1.5'])('refuses the grace %j', (grace) =>
		expect(() => expiresAt(now, '1', grace)).toThrow(/./),
	);

	it('rolls over midnight', () => {
		expect(expiresAt(new Date('2026-12-31T22:00:00Z'), '4')).toBe('2027-01-01T02:00:00Z');
	});

	it(`caps the lifetime at ${MAX_TTL_HOURS} hours`, () => {
		expect(MAX_TTL_HOURS).toBe(4);
	});

	it.each([
		['zero', '0'],
		['five', '5'],
		['a leading zero', '01'],
		['a sign', '+1'],
		['a negative number', '-1'],
		['a fraction', '1.5'],
		['an exponent', '1e0'],
		['hex', '0x2'],
		['NaN', 'NaN'],
		['Infinity', 'Infinity'],
		['empty', ''],
		['whitespace only', ' '],
		['a trailing newline', '2\n'],
		['a leading space', ' 2'],
		['a control character', '2\u0001'],
		['a C1 control character', '2\u0085'],
		['two digits over the cap', '12'],
		['an enormous number', '9'.repeat(400)],
	])('rejects %s', (_name, value) => {
		expect(() => expiresAt(now, value)).toThrow(/./);
	});
});
