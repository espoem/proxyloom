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

	it('caps total entries at maxEntries even when client-chosen hosts are all active', async () => {
		const store = new InMemoryRateLimitStore({ maxEntries: 3, sweepIntervalMs: 0 });
		const policy = { rate: 1, periodMs: 60_000, burst: 1 };
		const base = 1_000_000;

		for (let i = 0; i < 6; i += 1) {
			await store.checkAndConsume(`host-${i}.example`, policy, base);
		}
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
});
