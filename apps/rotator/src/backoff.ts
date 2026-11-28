import type { RandomFn } from './clock.js';
import { parseRetryAfter } from './retry-after.js';

export interface BackoffPolicy {
	/** Initial base delay for attempt 0 exponential backoff in milliseconds. */
	readonly baseDelayMs: number;
	/** Upper bound for both Retry-After and exponential backoff delays in milliseconds. */
	readonly maxDelayMs: number;
	/** Maximum number of retry attempts after the initial attempt (0 = no retries). */
	readonly maxAttempts: number;
}

export const DEFAULT_BACKOFF_POLICY: BackoffPolicy = {
	baseDelayMs: 500,
	maxDelayMs: 30_000,
	maxAttempts: 3,
};

export interface BackoffInput {
	readonly retryAfterHeader?: string | null;
	readonly attempt: number;
	readonly now: Date;
	readonly policy?: BackoffPolicy;
	readonly random?: RandomFn;
}

export interface BackoffDecision {
	readonly delayMs: number;
	readonly source: 'retry-after' | 'exponential-jitter';
	readonly shouldPauseHost: boolean;
}

/**
 * Computes the next retry delay for a `429` or `503` response.
 * Honours `Retry-After` (capped by `maxDelayMs`) when present and valid; otherwise applies
 * full-jitter exponential backoff: `uniform(0, min(maxDelayMs, baseDelayMs * 2^attempt))`.
 */
export function computeBackoffDelay(input: BackoffInput): BackoffDecision {
	const policy = input.policy ?? DEFAULT_BACKOFF_POLICY;
	const parsedRetryAfter = parseRetryAfter(input.retryAfterHeader, input.now);
	if (parsedRetryAfter !== undefined) {
		const delayMs = Math.min(policy.maxDelayMs, Math.max(0, parsedRetryAfter));
		return {
			delayMs,
			source: 'retry-after',
			shouldPauseHost: true,
		};
	}

	const random = input.random ?? Math.random;
	const attempt = Math.max(0, input.attempt);
	const exponent = Math.min(attempt, 30);
	const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
	const sample = Math.min(1, Math.max(0, random()));
	const delayMs = Math.floor(sample * cap);
	return {
		delayMs,
		source: 'exponential-jitter',
		shouldPauseHost: false,
	};
}
