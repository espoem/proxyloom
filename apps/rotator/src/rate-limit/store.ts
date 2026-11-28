export interface RateLimitPolicy {
	/** Requests permitted per `periodMs` (must be > 0). */
	readonly rate: number;
	/** Period length in milliseconds (must be > 0). */
	readonly periodMs: number;
	/** Maximum burst capacity in requests (integer >= 1). Default: 1. */
	readonly burst: number;
}

export type RateLimitReason = 'allowed' | 'rate_limit' | 'host_paused';

export interface RateLimitDecision {
	readonly allowed: boolean;
	readonly retryAfterMs: number;
	readonly resetAtMs: number;
	readonly remaining: number;
	readonly reason: RateLimitReason;
}

export interface RateLimitStore {
	/**
	 * Atomically checks and consumes one GCRA slot for `key`.
	 * When denied (by GCRA or an active host pause), state is left unchanged.
	 * `InMemoryRateLimitStore` honours `nowMs` (defaulting to its injected clock);
	 * `ValkeyRateLimitStore` always uses Valkey server `TIME` so replicas share one clock.
	 */
	checkAndConsume(key: string, policy: RateLimitPolicy, nowMs?: number): Promise<RateLimitDecision>;

	/**
	 * Pauses `key` for at least `durationMs` (for example after `Retry-After`).
	 * Never shortens an already-longer pause for the same key.
	 */
	pause(key: string, durationMs: number, nowMs?: number): Promise<void>;

	close(): Promise<void>;
}

export function validateRateLimitPolicy(policy: RateLimitPolicy): void {
	if (!Number.isFinite(policy.rate) || policy.rate <= 0) {
		throw new RangeError(`RateLimitPolicy.rate must be a positive finite number, got ${policy.rate}`);
	}
	if (!Number.isFinite(policy.periodMs) || policy.periodMs <= 0) {
		throw new RangeError(`RateLimitPolicy.periodMs must be a positive finite number, got ${policy.periodMs}`);
	}
	if (!Number.isInteger(policy.burst) || policy.burst < 1) {
		throw new RangeError(`RateLimitPolicy.burst must be an integer >= 1, got ${policy.burst}`);
	}
}
