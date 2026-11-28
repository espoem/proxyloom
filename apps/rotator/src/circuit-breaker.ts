import { systemClock, type Clock } from './clock.js';

export type CircuitState = 'closed' | 'half-open' | 'open';

export const CIRCUIT_STATE_VALUE: Record<CircuitState, number> = {
	closed: 0,
	'half-open': 1,
	open: 2,
};

export interface CircuitBreakerOptions {
	/** Consecutive failures in the closed state required to trip to open. Default: 5. */
	readonly failureThreshold?: number;
	/** Cool-down duration in milliseconds before an open breaker enters half-open. Default: 30_000. */
	readonly cooldownMs?: number;
	/** Maximum concurrent probe requests allowed in half-open. Default: 1. */
	readonly halfOpenMaxProbes?: number;
	readonly clock?: Clock;
	readonly onStateChange?: (from: CircuitState, to: CircuitState) => void;
}

export class CircuitBreaker {
	private readonly failureThreshold: number;
	private readonly cooldownMs: number;
	private readonly halfOpenMaxProbes: number;
	private readonly clock: Clock;
	private readonly onStateChange?: (from: CircuitState, to: CircuitState) => void;

	private state: CircuitState = 'closed';
	private generation = 0;
	private consecutiveFailures = 0;
	private openedAtMs: number | undefined;
	private inFlightProbes = 0;

	constructor(options: CircuitBreakerOptions = {}) {
		const failureThreshold = options.failureThreshold ?? 5;
		const cooldownMs = options.cooldownMs ?? 30_000;
		const halfOpenMaxProbes = options.halfOpenMaxProbes ?? 1;

		if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
			throw new RangeError(`failureThreshold must be a positive integer, got ${failureThreshold}`);
		}
		if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
			throw new RangeError(`cooldownMs must be a positive number, got ${cooldownMs}`);
		}
		if (!Number.isInteger(halfOpenMaxProbes) || halfOpenMaxProbes < 1) {
			throw new RangeError(`halfOpenMaxProbes must be a positive integer, got ${halfOpenMaxProbes}`);
		}

		this.failureThreshold = failureThreshold;
		this.cooldownMs = cooldownMs;
		this.halfOpenMaxProbes = halfOpenMaxProbes;
		this.clock = options.clock ?? systemClock;
		this.onStateChange = options.onStateChange;
	}

	getState(): CircuitState {
		this.advanceIfCooldownElapsed();
		return this.state;
	}

	/**
	 * Attempts to acquire a request slot on the breaker.
	 * Returns the breaker's current state generation token when allowed, or `undefined` when rejected.
	 * Pass the returned token back to `recordSuccess`, `recordFailure`, or `releaseProbe` so stale
	 * results from an earlier state epoch are ignored.
	 */
	acquire(): number | undefined {
		this.advanceIfCooldownElapsed();
		if (this.state === 'closed') {
			return this.generation;
		}
		if (this.state === 'open') {
			return undefined;
		}
		if (this.inFlightProbes >= this.halfOpenMaxProbes) {
			return undefined;
		}
		this.inFlightProbes += 1;
		return this.generation;
	}

	recordSuccess(generation?: number): boolean {
		this.advanceIfCooldownElapsed();
		if (generation !== undefined && generation !== this.generation) {
			return false;
		}
		if (this.state === 'open') {
			return false;
		}
		this.consecutiveFailures = 0;
		if (this.state === 'half-open') {
			this.inFlightProbes = 0;
			this.openedAtMs = undefined;
			this.transitionTo('closed');
		}
		return true;
	}

	recordFailure(generation?: number): boolean {
		this.advanceIfCooldownElapsed();
		if (generation !== undefined && generation !== this.generation) {
			return false;
		}
		if (this.state === 'open') {
			return false;
		}
		if (this.state === 'half-open') {
			this.inFlightProbes = 0;
			this.openedAtMs = this.clock.now();
			this.transitionTo('open');
			return true;
		}
		this.consecutiveFailures += 1;
		if (this.consecutiveFailures >= this.failureThreshold) {
			this.openedAtMs = this.clock.now();
			this.transitionTo('open');
		}
		return true;
	}

	releaseProbe(generation?: number): void {
		if (generation !== undefined && generation !== this.generation) {
			return;
		}
		if (this.state === 'half-open' && this.inFlightProbes > 0) {
			this.inFlightProbes -= 1;
		}
	}

	private advanceIfCooldownElapsed(): void {
		if (
			this.state === 'open' &&
			this.openedAtMs !== undefined &&
			this.clock.now() - this.openedAtMs >= this.cooldownMs
		) {
			this.inFlightProbes = 0;
			this.transitionTo('half-open');
		}
	}

	private transitionTo(next: CircuitState): void {
		if (this.state === next) {
			return;
		}
		const previous = this.state;
		this.state = next;
		this.generation += 1;
		this.onStateChange?.(previous, next);
	}
}
