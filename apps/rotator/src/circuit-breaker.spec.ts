import { CircuitBreaker, type CircuitState } from './circuit-breaker.js';

function createFakeClock(initialMs = 1_000_000) {
	let nowMs = initialMs;
	return {
		now: () => nowMs,
		advance: (deltaMs: number) => {
			nowMs += deltaMs;
		},
	};
}

describe('CircuitBreaker', () => {
	it('starts closed and opens after N consecutive failures', () => {
		const clock = createFakeClock();
		const transitions: Array<[CircuitState, CircuitState]> = [];
		const breaker = new CircuitBreaker({
			failureThreshold: 3,
			cooldownMs: 10_000,
			clock,
			onStateChange: (from, to) => transitions.push([from, to]),
		});

		expect(breaker.getState()).toBe('closed');
		const token = breaker.acquire();
		expect(token).toBeDefined();
		breaker.recordFailure(token!);
		breaker.recordFailure(token!);
		expect(breaker.getState()).toBe('closed');

		// A success resets the consecutive failure streak.
		breaker.recordSuccess(token!);
		breaker.recordFailure(token!);
		breaker.recordFailure(token!);
		expect(breaker.getState()).toBe('closed');

		// Third consecutive failure trips the breaker.
		breaker.recordFailure(token!);
		expect(breaker.getState()).toBe('open');
		expect(breaker.acquire()).toBeUndefined();
		expect(transitions).toEqual([['closed', 'open']]);
	});

	it('transitions open -> half-open after cooldown and limits concurrent probes', () => {
		const clock = createFakeClock();
		const transitions: Array<[CircuitState, CircuitState]> = [];
		const breaker = new CircuitBreaker({
			failureThreshold: 2,
			cooldownMs: 5_000,
			halfOpenMaxProbes: 1,
			clock,
			onStateChange: (from, to) => transitions.push([from, to]),
		});

		const token = breaker.acquire();
		breaker.recordFailure(token!);
		breaker.recordFailure(token!);
		expect(breaker.getState()).toBe('open');

		clock.advance(4_999);
		expect(breaker.getState()).toBe('open');
		expect(breaker.acquire()).toBeUndefined();

		clock.advance(1);
		expect(breaker.getState()).toBe('half-open');
		expect(breaker.acquire()).toBeDefined();
		// Second concurrent probe is rejected while first probe is in flight.
		expect(breaker.acquire()).toBeUndefined();
		expect(transitions).toEqual([
			['closed', 'open'],
			['open', 'half-open'],
		]);
	});

	it('transitions half-open -> closed on probe success', () => {
		const clock = createFakeClock();
		const transitions: Array<[CircuitState, CircuitState]> = [];
		const breaker = new CircuitBreaker({
			failureThreshold: 1,
			cooldownMs: 5_000,
			clock,
			onStateChange: (from, to) => transitions.push([from, to]),
		});

		breaker.recordFailure(breaker.acquire()!);
		clock.advance(5_000);
		const probe = breaker.acquire();
		expect(probe).toBeDefined();

		breaker.recordSuccess(probe!);
		expect(breaker.getState()).toBe('closed');
		expect(breaker.acquire()).toBeDefined();
		expect(breaker.acquire()).toBeDefined();
		expect(transitions).toEqual([
			['closed', 'open'],
			['open', 'half-open'],
			['half-open', 'closed'],
		]);
	});

	it('transitions half-open -> open on probe failure and restarts cooldown', () => {
		const clock = createFakeClock();
		const transitions: Array<[CircuitState, CircuitState]> = [];
		const breaker = new CircuitBreaker({
			failureThreshold: 1,
			cooldownMs: 5_000,
			clock,
			onStateChange: (from, to) => transitions.push([from, to]),
		});

		breaker.recordFailure(breaker.acquire()!);
		clock.advance(5_000);
		const probe = breaker.acquire();
		expect(probe).toBeDefined();

		breaker.recordFailure(probe!);
		expect(breaker.getState()).toBe('open');
		expect(breaker.acquire()).toBeUndefined();

		clock.advance(4_999);
		expect(breaker.getState()).toBe('open');
		clock.advance(1);
		expect(breaker.getState()).toBe('half-open');
		expect(breaker.acquire()).toBeDefined();

		expect(transitions).toEqual([
			['closed', 'open'],
			['open', 'half-open'],
			['half-open', 'open'],
			['open', 'half-open'],
		]);
	});

	it('releases an aborted half-open probe slot without tripping', () => {
		const clock = createFakeClock();
		const breaker = new CircuitBreaker({
			failureThreshold: 1,
			cooldownMs: 1_000,
			halfOpenMaxProbes: 1,
			clock,
		});

		breaker.recordFailure(breaker.acquire()!);
		clock.advance(1_000);
		const probe = breaker.acquire();
		expect(probe).toBeDefined();
		expect(breaker.acquire()).toBeUndefined();

		breaker.releaseProbe(probe!);
		expect(breaker.getState()).toBe('half-open');
		expect(breaker.acquire()).toBeDefined();
	});

	it('rejects invalid configuration', () => {
		expect(() => new CircuitBreaker({ failureThreshold: 0 })).toThrow(RangeError);
		expect(() => new CircuitBreaker({ cooldownMs: 0 })).toThrow(RangeError);
		expect(() => new CircuitBreaker({ halfOpenMaxProbes: 0 })).toThrow(RangeError);
	});

	it('ignores stale results that arrive after the breaker changed state', () => {
		const clock = createFakeClock();
		const breaker = new CircuitBreaker({
			failureThreshold: 1,
			cooldownMs: 5_000,
			halfOpenMaxProbes: 1,
			clock,
		});

		// Request acquired while closed.
		const closedToken = breaker.acquire();
		expect(closedToken!).toBeDefined();

		// Another request trips the breaker to open.
		const tripToken = breaker.acquire();
		expect(tripToken!).toBeDefined();
		breaker.recordFailure(tripToken!);
		expect(breaker.getState()).toBe('open');

		// Stale failure arriving during open must NOT extend cooldown.
		clock.advance(4_000);
		breaker.recordFailure(closedToken!);
		clock.advance(1_000);
		expect(breaker.getState()).toBe('half-open');

		// Acquire an active probe in half-open.
		const probeToken = breaker.acquire();
		expect(probeToken!).toBeDefined();
		expect(breaker.acquire()).toBeUndefined();

		// Stale success from the earlier closed epoch must NOT close the half-open breaker.
		breaker.recordSuccess(closedToken!);
		expect(breaker.getState()).toBe('half-open');
		expect(breaker.acquire()).toBeUndefined();

		// Stale failure from the earlier closed epoch must NOT reopen or clear inFlightProbes.
		breaker.recordFailure(closedToken!);
		expect(breaker.getState()).toBe('half-open');
		expect(breaker.acquire()).toBeUndefined();

		// Stale releaseProbe must NOT free the active probe slot.
		breaker.releaseProbe(closedToken!);
		expect(breaker.acquire()).toBeUndefined();

		// Now the actual probe succeeds and closes the breaker.
		breaker.recordSuccess(probeToken!);
		expect(breaker.getState()).toBe('closed');
	});

	it('requires the generation token on every outcome call', () => {
		const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000 });
		const token = breaker.acquire();
		expect(token).toBeDefined();

		// @ts-expect-error the generation token is required
		expect(breaker.recordFailure()).toBe(false);
		expect(breaker.getState()).toBe('closed');
		// @ts-expect-error the generation token is required
		expect(breaker.recordSuccess()).toBe(false);
		// @ts-expect-error the generation token is required
		breaker.releaseProbe();

		expect(breaker.recordFailure(token!)).toBe(true);
		expect(breaker.getState()).toBe('open');
	});
});
