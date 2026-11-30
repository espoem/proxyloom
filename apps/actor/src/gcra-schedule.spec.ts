import { describe, expect, it } from 'vitest';
import { firstEarlyRequest } from '../fixtures/gcra-schedule.js';
import type { RecordedRequest } from '../fixtures/server.js';

const at = (...times: number[]): RecordedRequest[] =>
	times.map((atMs) => ({ atMs, host: 'h', path: '/', headers: {} }) as RecordedRequest);

describe('GCRA schedule check', () => {
	it('accepts the exact schedule', () => {
		expect(firstEarlyRequest(at(0, 500, 1_000, 1_500), 500)).toBeUndefined();
	});

	it('accepts late requests however late they are, and a late request followed by an on-time one', () => {
		expect(firstEarlyRequest(at(0, 900, 1_400, 1_500), 500)).toBeUndefined();
		expect(firstEarlyRequest(at(0, 5_000, 5_100), 500)).toBeUndefined();
	});

	it('rejects a burst, which is what a missing limiter produces', () => {
		expect(firstEarlyRequest(at(0, 5, 10, 15, 20, 25), 500)).toBe(1);
	});
});
