import { randomUUID } from 'node:crypto';
import { ValkeyContainer, type StartedValkeyContainer } from '@testcontainers/valkey';
import { describeRateLimitStoreContract } from './rate-limit-store.contract.js';
import type { RateLimitPolicy } from './store.js';
import { ValkeyRateLimitStore } from './valkey-store.js';

const VALKEY_IMAGE = 'docker.io/valkey/valkey:9.2.1-alpine';

describe('ValkeyRateLimitStore (Testcontainers)', () => {
	let container: StartedValkeyContainer;
	let connectionUrl: string;

	beforeAll(async () => {
		container = await new ValkeyContainer(VALKEY_IMAGE).start();
		connectionUrl = container.getConnectionUrl();
	});

	afterAll(async () => {
		await container?.stop();
	});

	describeRateLimitStoreContract('ValkeyRateLimitStore', {
		createStore: () =>
			new ValkeyRateLimitStore({
				url: connectionUrl,
				keyPrefix: `proxyloom:test:${randomUUID()}`,
			}),
		usesServerTime: true,
	});

	it('enforces atomic GCRA limits and host pauses across two replicas even with wildly skewed local clocks', async () => {
		const keyPrefix = `proxyloom:replica:${randomUUID()}`;
		const replicaA = new ValkeyRateLimitStore({ url: connectionUrl, keyPrefix });
		const replicaB = new ValkeyRateLimitStore({ url: connectionUrl, keyPrefix });

		try {
			const policy: RateLimitPolicy = { rate: 1, periodMs: 2_000, burst: 3 };
			// Pass deliberately skewed local clocks (hours/years apart); Valkey must use its own server TIME.
			const skewedA = 1_000;
			const skewedB = 9_999_999_999_999;

			// Fan out 10 concurrent acquisitions across two separate Valkey clients with skewed local timestamps.
			const decisions = await Promise.all([
				replicaA.checkAndConsume('nrpzs.uzis.cz', policy, skewedA),
				replicaB.checkAndConsume('nrpzs.uzis.cz', policy, skewedB),
				replicaA.checkAndConsume('nrpzs.uzis.cz', policy, skewedA),
				replicaB.checkAndConsume('nrpzs.uzis.cz', policy, skewedB),
				replicaA.checkAndConsume('nrpzs.uzis.cz', policy, skewedA),
				replicaB.checkAndConsume('nrpzs.uzis.cz', policy, skewedB),
				replicaA.checkAndConsume('nrpzs.uzis.cz', policy, skewedA),
				replicaB.checkAndConsume('nrpzs.uzis.cz', policy, skewedB),
				replicaA.checkAndConsume('nrpzs.uzis.cz', policy, skewedA),
				replicaB.checkAndConsume('nrpzs.uzis.cz', policy, skewedB),
			]);

			const allowedCount = decisions.filter((d) => d.allowed).length;
			const deniedCount = decisions.filter((d) => !d.allowed && d.reason === 'rate_limit').length;
			expect(allowedCount).toBe(3);
			expect(deniedCount).toBe(7);

			// A Retry-After pause recorded by replica A is immediately enforced on replica B regardless of skewed nowMs.
			await replicaA.pause('ema.europa.eu', 2_000, skewedA);
			const fromReplicaB = await replicaB.checkAndConsume('ema.europa.eu', policy, skewedB);
			expect(fromReplicaB.allowed).toBe(false);
			expect(fromReplicaB.reason).toBe('host_paused');
			expect(fromReplicaB.retryAfterMs).toBeGreaterThan(1_000);
			expect(fromReplicaB.retryAfterMs).toBeLessThanOrEqual(2_000);
		} finally {
			await Promise.all([replicaA.close(), replicaB.close()]);
		}
	});
});
