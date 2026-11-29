import { validateRateLimitPolicy, type RateLimitDecision, type RateLimitPolicy } from './store.js';

export interface GcraState {
	readonly tatMs: number;
	readonly pausedUntilMs: number;
}

export interface GcraEvaluation {
	readonly decision: RateLimitDecision;
	readonly nextState: GcraState;
	readonly stateChanged: boolean;
}

export interface GcraParameters {
	readonly emissionIntervalMs: number;
	readonly burstToleranceMs: number;
}

export const GCRA_FLOAT_EPSILON = 1e-9;

export function computeGcraParameters(policy: RateLimitPolicy): GcraParameters {
	validateRateLimitPolicy(policy);
	const emissionIntervalMs = policy.periodMs / policy.rate;
	const burstToleranceMs = (policy.burst - 1) * emissionIntervalMs;
	return { emissionIntervalMs, burstToleranceMs };
}

/**
 * Pure GCRA (Virtual Scheduling) state transition shared by `InMemoryRateLimitStore`
 * and mirrored identically in `GCRA_CONSUME_LUA`.
 *
 * On denial, `resetAtMs` is the earliest timestamp at which capacity becomes available:
 * - For a GCRA rate-limit denial: `ceil(TAT - tau)` (i.e. `allowAt`).
 * - For an active host pause: `ceil(max(pausedUntilMs, TAT - tau))`.
 */
export function evaluateGcra(state: GcraState, policy: RateLimitPolicy, nowMs: number): GcraEvaluation {
	const { emissionIntervalMs, burstToleranceMs } = computeGcraParameters(policy);

	if (state.pausedUntilMs > nowMs) {
		const allowAt = state.tatMs - burstToleranceMs;
		const resetAtMs = Math.ceil(Math.max(state.pausedUntilMs, allowAt));
		return {
			decision: {
				allowed: false,
				retryAfterMs: Math.ceil(state.pausedUntilMs - nowMs),
				resetAtMs,
				remaining: 0,
				reason: 'host_paused',
			},
			nextState: state,
			stateChanged: false,
		};
	}

	const tat = Math.max(state.tatMs, nowMs);
	const allowAt = tat - burstToleranceMs;

	if (nowMs + GCRA_FLOAT_EPSILON < allowAt) {
		return {
			decision: {
				allowed: false,
				retryAfterMs: Math.max(1, Math.ceil(allowAt - nowMs)),
				resetAtMs: Math.ceil(allowAt),
				remaining: 0,
				reason: 'rate_limit',
			},
			nextState: state,
			stateChanged: false,
		};
	}

	const newTat = tat + emissionIntervalMs;
	const remaining = Math.max(
		0,
		Math.floor((nowMs + burstToleranceMs + emissionIntervalMs - newTat) / emissionIntervalMs + GCRA_FLOAT_EPSILON),
	);

	return {
		decision: {
			allowed: true,
			retryAfterMs: 0,
			resetAtMs: Math.ceil(newTat),
			remaining,
			reason: 'allowed',
		},
		nextState: {
			tatMs: newTat,
			pausedUntilMs: 0,
		},
		stateChanged: true,
	};
}
