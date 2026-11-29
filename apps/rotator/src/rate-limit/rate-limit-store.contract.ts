import type { RateLimitPolicy, RateLimitStore } from './store.js';

export interface RateLimitStoreHarness {
	createStore(): Promise<RateLimitStore> | RateLimitStore;
	cleanup?(store: RateLimitStore): Promise<void> | void;
	/** Returns current timestamp in milliseconds for deterministic tests (ignored when usesServerTime is true). */
	now?(): number;
	/** Advances time by `ms` (instant for fake clocks; sleeps for server-clock stores). */
	advance?(ms: number): Promise<void> | void;
	/** True when the store uses server-side wall time (e.g. Valkey `TIME`) rather than the caller's `nowMs`. */
	readonly usesServerTime?: boolean;
}

/**
 * Shared seam contract suite executed against every `RateLimitStore` implementation
 * (in-memory in unit tests and Valkey in Testcontainers integration tests).
 */
export function describeRateLimitStoreContract(name: string, harness: RateLimitStoreHarness): void {
	describe(`RateLimitStore contract: ${name}`, () => {
		let store: RateLimitStore;
		let fakeNowMs = 1_700_000_000_000;
		const usesServerTime = harness.usesServerTime ?? false;

		const currentNow = (): number => {
			if (harness.now) {
				return harness.now();
			}
			return usesServerTime ? Date.now() : fakeNowMs;
		};

		const advanceTime = async (ms: number): Promise<void> => {
			if (harness.advance) {
				await harness.advance(ms);
				return;
			}
			if (usesServerTime) {
				await new Promise((resolve) => setTimeout(resolve, ms));
			} else {
				fakeNowMs += ms;
			}
		};

		beforeEach(async () => {
			fakeNowMs = 1_700_000_000_000;
			store = await harness.createStore();
		});

		afterEach(async () => {
			if (harness.cleanup) {
				await harness.cleanup(store);
			} else {
				await store.close();
			}
		});

		it('enforces exact GCRA emission interval spacing when burst is 1', async () => {
			const periodMs = usesServerTime ? 250 : 1_000;
			const policy: RateLimitPolicy = { rate: 1, periodMs, burst: 1 };
			const base = currentNow();

			const first = await store.checkAndConsume('nrpzs.uzis.cz', policy, base);
			expect(first.allowed).toBe(true);
			expect(first.retryAfterMs).toBe(0);
			expect(first.remaining).toBe(0);
			expect(first.reason).toBe('allowed');
			if (!usesServerTime) {
				expect(first.resetAtMs).toBe(base + periodMs);
			}

			await advanceTime(usesServerTime ? 40 : 250);
			const tooEarlyNow = currentNow();
			const tooEarly = await store.checkAndConsume('nrpzs.uzis.cz', policy, tooEarlyNow);
			expect(tooEarly.allowed).toBe(false);
			expect(tooEarly.remaining).toBe(0);
			expect(tooEarly.reason).toBe('rate_limit');
			if (!usesServerTime) {
				expect(tooEarly.retryAfterMs).toBe(750);
				expect(tooEarly.resetAtMs).toBe(base + 1_000);
			} else {
				expect(tooEarly.retryAfterMs).toBeGreaterThan(0);
				expect(tooEarly.retryAfterMs).toBeLessThanOrEqual(periodMs);
			}

			if (!usesServerTime) {
				await advanceTime(749);
				const oneMsEarly = await store.checkAndConsume('nrpzs.uzis.cz', policy, currentNow());
				expect(oneMsEarly.allowed).toBe(false);
				expect(oneMsEarly.retryAfterMs).toBe(1);
				await advanceTime(1);
			} else {
				await advanceTime(periodMs);
			}

			const onBoundaryNow = currentNow();
			const onBoundary = await store.checkAndConsume('nrpzs.uzis.cz', policy, onBoundaryNow);
			expect(onBoundary.allowed).toBe(true);
			expect(onBoundary.retryAfterMs).toBe(0);
			expect(onBoundary.remaining).toBe(0);
			expect(onBoundary.reason).toBe('allowed');
			if (!usesServerTime) {
				expect(onBoundary.resetAtMs).toBe(base + 2_000);
			}
		});

		it('permits bursts up to burst tolerance, reports resetAtMs as TAT - tau on denial, and refills after idle time', async () => {
			const emissionMs = usesServerTime ? 200 : 500;
			const policy: RateLimitPolicy = { rate: 2, periodMs: emissionMs * 2, burst: 3 };
			const base = currentNow();

			const r1 = await store.checkAndConsume('ema.europa.eu', policy, base);
			const r2 = await store.checkAndConsume('ema.europa.eu', policy, base);
			const r3 = await store.checkAndConsume('ema.europa.eu', policy, base);
			const r4 = await store.checkAndConsume('ema.europa.eu', policy, base);

			expect(r1.allowed).toBe(true);
			expect(r1.remaining).toBe(2);
			expect(r2.allowed).toBe(true);
			expect(r2.remaining).toBe(1);
			expect(r3.allowed).toBe(true);
			expect(r3.remaining).toBe(0);
			expect(r4.allowed).toBe(false);
			expect(r4.remaining).toBe(0);
			expect(r4.reason).toBe('rate_limit');

			if (!usesServerTime) {
				// TAT = base + 3 * 500 = base + 1500; tau = (3 - 1) * 500 = 1000.
				// Capacity becomes available at TAT - tau = base + 500 (NOT TAT = base + 1500).
				expect(r4).toEqual({
					allowed: false,
					retryAfterMs: 500,
					resetAtMs: base + 500,
					remaining: 0,
					reason: 'rate_limit',
				});
			} else {
				// On denial, resetAtMs is TAT - tau (~base + emissionMs), far earlier than TAT (~base + 3 * emissionMs).
				const waitUntilReset = r4.resetAtMs - base;
				expect(r4.retryAfterMs).toBeGreaterThan(0);
				expect(r4.retryAfterMs).toBeLessThanOrEqual(emissionMs + 20);
				expect(waitUntilReset).toBeGreaterThan(0);
				expect(waitUntilReset).toBeLessThan(emissionMs * 2);
			}

			// After one emission interval, one more slot opens.
			await advanceTime(usesServerTime ? emissionMs + 30 : emissionMs);
			const r5 = await store.checkAndConsume('ema.europa.eu', policy, currentNow());
			expect(r5.allowed).toBe(true);
			expect(r5.remaining).toBe(0);

			// After a long idle gap (>= burst * emissionMs), full burst capacity is available again.
			await advanceTime(usesServerTime ? emissionMs * 4 : 10_000);
			const afterIdle = await store.checkAndConsume('ema.europa.eu', policy, currentNow());
			expect(afterIdle.allowed).toBe(true);
			expect(afterIdle.remaining).toBe(2);
		});

		it('isolates rate limits across distinct hosts', async () => {
			const periodMs = usesServerTime ? 500 : 1_000;
			const policy: RateLimitPolicy = { rate: 1, periodMs, burst: 1 };
			const base = currentNow();

			expect((await store.checkAndConsume('host-a.example', policy, base)).allowed).toBe(true);
			await advanceTime(usesServerTime ? 20 : 100);
			const now = currentNow();
			expect((await store.checkAndConsume('host-a.example', policy, now)).allowed).toBe(false);
			expect((await store.checkAndConsume('host-b.example', policy, now)).allowed).toBe(true);
		});

		it('pauses only the specified host and never shortens an active pause', async () => {
			const policy: RateLimitPolicy = { rate: 10, periodMs: 1_000, burst: 5 };
			const pauseMs = usesServerTime ? 400 : 2_000;
			const shortPauseMs = usesServerTime ? 50 : 300;
			const step1 = usesServerTime ? 30 : 200;
			const step2 = usesServerTime ? 40 : 300;

			await store.pause('nrpzs.uzis.cz', pauseMs, currentNow());

			// Shorter pause does not overwrite the longer pause.
			await advanceTime(step1);
			await store.pause('nrpzs.uzis.cz', shortPauseMs, currentNow());

			await advanceTime(step2);
			const paused = await store.checkAndConsume('nrpzs.uzis.cz', policy, currentNow());
			expect(paused.allowed).toBe(false);
			expect(paused.reason).toBe('host_paused');
			expect(paused.remaining).toBe(0);
			if (!usesServerTime) {
				expect(paused.retryAfterMs).toBe(1_500);
			} else {
				expect(paused.retryAfterMs).toBeGreaterThan(150);
			}

			// Other hosts remain unaffected.
			const otherHost = await store.checkAndConsume('ema.europa.eu', policy, currentNow());
			expect(otherHost.allowed).toBe(true);

			// Once the pause expires, requests proceed without having burned TAT while paused.
			await advanceTime(usesServerTime ? pauseMs : 1_500);
			const resumed = await store.checkAndConsume('nrpzs.uzis.cz', policy, currentNow());
			expect(resumed.allowed).toBe(true);
			expect(resumed.remaining).toBe(4);
		});

		it('rejects invalid policy values', async () => {
			const base = currentNow();
			await expect(store.checkAndConsume('host', { rate: 0, periodMs: 1_000, burst: 1 }, base)).rejects.toThrow(
				RangeError,
			);
			await expect(store.checkAndConsume('host', { rate: 1, periodMs: 0, burst: 1 }, base)).rejects.toThrow(RangeError);
			await expect(store.checkAndConsume('host', { rate: 1, periodMs: 1_000, burst: 0 }, base)).rejects.toThrow(
				RangeError,
			);
		});
	});
}
