import { parseRetryAfter } from './retry-after.js';

const now = new Date('2026-11-28T12:00:00Z');

describe('parseRetryAfter', () => {
	it('reads delay-seconds', () => {
		expect(parseRetryAfter('120', now)).toBe(120_000);
		expect(parseRetryAfter(' 0 ', now)).toBe(0);
	});

	it('reads an HTTP-date relative to now', () => {
		expect(parseRetryAfter('Sat, 28 Nov 2026 12:00:30 GMT', now)).toBe(30_000);
	});

	it('treats a date in the past as retry now', () => {
		expect(parseRetryAfter('Sat, 28 Nov 2026 11:00:00 GMT', now)).toBe(0);
	});

	it.each([undefined, null, '', '-5', '1.5', 'soon', 'Sat, 99 Foo 2026 25:00:00 GMT'])(
		'returns undefined for %j',
		(header) => {
			expect(parseRetryAfter(header, now)).toBeUndefined();
		},
	);
});
