import { InMemoryRateLimitStore } from './memory-store.js';
import { describeRateLimitStoreContract } from './rate-limit-store.contract.js';

describeRateLimitStoreContract('InMemoryRateLimitStore', {
	createStore: () => new InMemoryRateLimitStore(),
});

describe('InMemoryRateLimitStore eviction and bounds', () => {
	it('drops expired entries whose TAT and pause are in the past', async () => {
		const store = new InMemoryRateLimitStore({ maxEntries: 10, sweepIntervalMs: 0 });
		const policy = { rate: 1, periodMs: 1_000, burst: 1 };
		const base = 1_000_000;

		await store.checkAndConsume('expired-a.example', policy, base);
		await store.pause('expired-b.example', 500, base);
		await store.pause('still-active.example', 5_000, base);
		expect(store.size).toBe(3);

		// At base + 2_000, expired-a (tat = base+1000) and expired-b (pause = base+500) are expired.
		const evicted = store.sweep(base + 2_000);
		expect(evicted).toBe(2);
		expect(store.size).toBe(1);

		await store.close();
	});

	it('caps total entries at maxEntries by refusing new keys, not by evicting live ones', async () => {
		const store = new InMemoryRateLimitStore({ maxEntries: 3, sweepIntervalMs: 0 });
		const policy = { rate: 1, periodMs: 60_000, burst: 1 };
		const base = 1_000_000;

		const decisions: boolean[] = [];
		for (let i = 0; i < 6; i += 1) {
			decisions.push((await store.checkAndConsume(`host-${i}.example`, policy, base)).allowed);
		}
		expect(decisions).toEqual([true, true, true, false, false, false]);
		expect(store.size).toBe(3);

		// Pausing another distinct host also respects maxEntries.
		await store.pause('host-paused.example', 60_000, base);
		expect(store.size).toBe(3);

		await store.close();
	});

	it('runs a periodic unrefd sweep timer that evicts expired entries and stops on close', async () => {
		let nowMs = 1_000_000;
		const store = new InMemoryRateLimitStore({
			maxEntries: 100,
			sweepIntervalMs: 25,
			clock: { now: () => nowMs },
		});
		const policy = { rate: 1, periodMs: 500, burst: 1 };

		await store.checkAndConsume('ephemeral.example', policy, nowMs);
		expect(store.size).toBe(1);

		nowMs += 1_000;
		await new Promise((resolve) => setTimeout(resolve, 75));
		expect(store.size).toBe(0);

		await store.close();
	});

	it('keeps a throttled victim throttled after 1000 other client-chosen keys (F4)', async () => {
		const store = new InMemoryRateLimitStore({ maxEntries: 100, sweepIntervalMs: 0 });
		const policy = { rate: 1, periodMs: 60_000, burst: 1 };
		const base = 1_000_000;

		expect((await store.checkAndConsume('victim.example', policy, base)).allowed).toBe(true);
		await store.pause('paused-victim.example', 30_000, base);

		for (let i = 0; i < 1_000; i += 1) {
			await store.checkAndConsume(`k${i}.example`, policy, base + 1);
		}

		const victim = await store.checkAndConsume('victim.example', policy, base + 2);
		expect(victim.allowed).toBe(false);
		expect(victim.reason).toBe('rate_limit');
		const paused = await store.checkAndConsume('paused-victim.example', policy, base + 2);
		expect(paused.allowed).toBe(false);
		expect(paused.reason).toBe('host_paused');
		expect(store.size).toBe(100);

		await store.close();
	});

	it('denies a new key at capacity with Retry-After of one emission interval, and ignores a pause for it', async () => {
		const store = new InMemoryRateLimitStore({ maxEntries: 1, sweepIntervalMs: 0 });
		const policy = { rate: 2, periodMs: 1_000, burst: 1 };
		const base = 1_000_000;

		await store.checkAndConsume('a.example', policy, base);
		const denied = await store.checkAndConsume('b.example', policy, base);
		expect(denied).toMatchObject({ allowed: false, retryAfterMs: 500, reason: 'rate_limit' });

		await store.pause('c.example', 5_000, base);
		expect(store.size).toBe(1);

		// Expired entries are still swept, so a new key is admitted after a.example expires.
		const later = await store.checkAndConsume('b.example', policy, base + 500);
		expect(later.allowed).toBe(true);

		await store.close();
	});
});
