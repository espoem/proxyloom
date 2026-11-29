import { computeBackoffDelay, DEFAULT_BACKOFF_POLICY, type BackoffPolicy } from './backoff.js';

describe('computeBackoffDelay', () => {
	const now = new Date('2026-11-28T12:00:00Z');
	const policy: BackoffPolicy = {
		baseDelayMs: 500,
		maxDelayMs: 10_000,
		maxAttempts: 4,
	};

	it('honours numeric Retry-After and marks source as retry-after', () => {
		const decision = computeBackoffDelay({
			retryAfterHeader: '3',
			attempt: 0,
			now,
			policy,
			random: () => 0.5,
		});

		expect(decision).toEqual({
			delayMs: 3_000,
			source: 'retry-after',
			shouldPauseHost: true,
		});
	});

	it('honours HTTP-date Retry-After and caps it at maxDelayMs', () => {
		const decision = computeBackoffDelay({
			retryAfterHeader: 'Sat, 28 Nov 2026 12:01:00 GMT',
			attempt: 0,
			now,
			policy,
			random: () => 0.5,
		});

		expect(decision).toEqual({
			delayMs: 10_000,
			source: 'retry-after',
			shouldPauseHost: true,
		});
	});

	it('falls back to full-jitter exponential backoff when Retry-After is absent or invalid', () => {
		const attempt0 = computeBackoffDelay({
			retryAfterHeader: undefined,
			attempt: 0,
			now,
			policy,
			random: () => 0.5,
		});
		const attempt1 = computeBackoffDelay({
			retryAfterHeader: 'invalid-header',
			attempt: 1,
			now,
			policy,
			random: () => 0.5,
		});
		const attempt2 = computeBackoffDelay({
			retryAfterHeader: null,
			attempt: 2,
			now,
			policy,
			random: () => 1,
		});

		expect(attempt0).toEqual({ delayMs: 250, source: 'exponential-jitter', shouldPauseHost: false });
		expect(attempt1).toEqual({ delayMs: 500, source: 'exponential-jitter', shouldPauseHost: false });
		expect(attempt2).toEqual({ delayMs: 2_000, source: 'exponential-jitter', shouldPauseHost: false });
	});

	it('bounds exponential backoff by maxDelayMs even on high attempt numbers', () => {
		const decision = computeBackoffDelay({
			retryAfterHeader: undefined,
			attempt: 20,
			now,
			policy,
			random: () => 0.9,
		});

		expect(decision.delayMs).toBe(9_000);
		expect(decision.delayMs).toBeLessThanOrEqual(policy.maxDelayMs);
	});

	it('produces zero delay when random returns 0', () => {
		const decision = computeBackoffDelay({
			retryAfterHeader: undefined,
			attempt: 3,
			now,
			policy: DEFAULT_BACKOFF_POLICY,
			random: () => 0,
		});

		expect(decision.delayMs).toBe(0);
	});
});
