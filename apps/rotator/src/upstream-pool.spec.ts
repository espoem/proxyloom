import { sanitizeUpstreamUrl, UpstreamPool } from './upstream-pool.js';

function createFakeClock(initialMs = 1_000_000) {
	let nowMs = initialMs;
	return {
		now: () => nowMs,
		advance: (deltaMs: number) => {
			nowMs += deltaMs;
		},
	};
}

describe('sanitizeUpstreamUrl', () => {
	it('strips credentials and path from upstream URLs', () => {
		expect(sanitizeUpstreamUrl('http://auto:super-secret@proxy.apify.com:8000/', 0)).toBe(
			'http://proxy.apify.com:8000',
		);
		expect(sanitizeUpstreamUrl('https://user:pass@egress.local:8443/path?x=1', 0)).toBe('https://egress.local:8443');
		expect(sanitizeUpstreamUrl('http://127.0.0.1:8888', 0)).toBe('http://127.0.0.1:8888');
	});

	it('rejects unsupported protocols', () => {
		expect(() => sanitizeUpstreamUrl('socks5://127.0.0.1:1080', 0)).toThrow(RangeError);
	});

	it('redacts credentials when rejecting a malformed upstream URL', () => {
		const malformed = 'http://auto:s3cr3t-pass@proxy.internal:8888:bad';
		let firstError: unknown;
		try {
			sanitizeUpstreamUrl(malformed, 0);
		} catch (error) {
			firstError = error;
		}
		expect(firstError).toBeInstanceOf(RangeError);
		const firstMessage = firstError instanceof Error ? firstError.message : String(firstError);
		expect(firstMessage).not.toContain('s3cr3t-pass');
		expect(firstMessage).not.toContain('auto:s3cr3t');

		const withAtInPassword = 'http://auto:p@ssword-secret@proxy.internal:badport/path';
		let secondError: unknown;
		try {
			sanitizeUpstreamUrl(withAtInPassword, 0);
		} catch (error) {
			secondError = error;
		}
		expect(secondError).toBeInstanceOf(RangeError);
		const secondMessage = secondError instanceof Error ? secondError.message : String(secondError);
		expect(secondMessage).not.toContain('p@ssword-secret');
		expect(secondMessage).not.toContain('ssword-secret');
	});
});

describe('sanitizeUpstreamUrl invalid URL messages (F1)', () => {
	const hostile = [
		'http://auto:ab/cd+ef@proxy:8000',
		'http://u:p%40ss@h:1:bad',
		'http://u:pa#ss@h:80:bad',
		'http://u:pa?ss=1@h:bad',
	];

	it.each(hostile)('never puts the raw URL in the error for %s', (raw) => {
		let caught: unknown;
		try {
			sanitizeUpstreamUrl(raw, 3);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RangeError);
		const error = caught as RangeError;
		expect(error.message).toBe('Invalid upstream URL at ROTATOR_UPSTREAMS index 3');
		expect(error.cause).toBeUndefined();
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(
			/ab\/cd|ef@|p%40ss|pa#ss|pa\?ss|auto:/,
		);
	});

	it('reports the index of the offending entry when the pool is built', () => {
		expect(() => new UpstreamPool(['http://ok.local:1', 'http://auto:ab/cd+ef@proxy:8000'])).toThrow(
			'Invalid upstream URL at ROTATOR_UPSTREAMS index 1',
		);
	});
});

describe('UpstreamPool', () => {
	it('rotates round-robin across healthy upstreams and flags rotations', () => {
		const pool = new UpstreamPool(['http://u1.local:8080', 'http://u2.local:8080', 'http://u3.local:8080']);

		const picks = [pool.acquire(), pool.acquire(), pool.acquire(), pool.acquire()];

		expect(picks.map((pick) => pick?.upstream.id)).toEqual([
			'http://u1.local:8080',
			'http://u2.local:8080',
			'http://u3.local:8080',
			'http://u1.local:8080',
		]);
		expect(picks.map((pick) => pick?.rotated)).toEqual([false, true, true, true]);
	});

	it('never exposes credentials in upstream ids or snapshots', () => {
		const pool = new UpstreamPool(['http://auto:top-secret-password@proxy.internal:8000']);
		const pick = pool.acquire();

		expect(pick?.upstream.id).toBe('http://proxy.internal:8000');
		expect(pick?.upstream.id).not.toContain('top-secret-password');
		expect(JSON.stringify(pool.getSnapshots())).not.toContain('top-secret-password');
	});

	it('skips upstreams whose circuit breaker is open and probes them after cooldown', () => {
		const clock = createFakeClock();
		const pool = new UpstreamPool(['http://u1.local:8080', 'http://u2.local:8080'], {
			clock,
			breaker: { failureThreshold: 2, cooldownMs: 5_000 },
		});

		const first = pool.acquire();
		expect(first?.upstream.id).toBe('http://u1.local:8080');
		pool.recordFailure('http://u1.local:8080', first!.token);
		pool.recordFailure('http://u1.local:8080', first!.token);

		// u1 is now open; subsequent picks stay on u2.
		expect(pool.acquire()?.upstream.id).toBe('http://u2.local:8080');
		expect(pool.acquire()?.upstream.id).toBe('http://u2.local:8080');
		expect(pool.acquire()?.rotated).toBe(false);

		// After cooldown, u1 enters half-open and is probed once.
		clock.advance(5_000);
		const probe = pool.acquire();
		expect(probe?.upstream.id).toBe('http://u1.local:8080');
		expect(probe?.rotated).toBe(true);

		// Probe succeeds -> u1 returns to healthy rotation.
		pool.recordSuccess('http://u1.local:8080', probe!.token);
		expect(pool.acquire()?.upstream.id).toBe('http://u2.local:8080');
		expect(pool.acquire()?.upstream.id).toBe('http://u1.local:8080');
	});

	it('returns undefined when all upstreams are open or the pool is empty', () => {
		const emptyPool = new UpstreamPool([]);
		expect(emptyPool.size).toBe(0);
		expect(emptyPool.acquire()).toBeUndefined();

		const clock = createFakeClock();
		const pool = new UpstreamPool(['http://u1.local:8080'], {
			clock,
			breaker: { failureThreshold: 1, cooldownMs: 10_000 },
		});
		const pick = pool.acquire();
		expect(pick?.upstream.id).toBe('http://u1.local:8080');
		pool.recordFailure('http://u1.local:8080', pick!.token);
		expect(pool.acquire()).toBeUndefined();
	});

	it('tracks a bounded EWMA health score per upstream', () => {
		const pool = new UpstreamPool(['http://u1.local:8080'], {
			healthAlpha: 0.5,
			breaker: { failureThreshold: 5, cooldownMs: 10_000 },
		});

		expect(pool.getSnapshots()[0]?.healthScore).toBe(1);
		const token = pool.acquire()!.token;

		pool.recordFailure('http://u1.local:8080', token);
		expect(pool.getSnapshots()[0]?.healthScore).toBe(0.5);

		pool.recordFailure('http://u1.local:8080', token);
		expect(pool.getSnapshots()[0]?.healthScore).toBe(0.25);

		pool.recordSuccess('http://u1.local:8080', token);
		expect(pool.getSnapshots()[0]?.healthScore).toBe(0.625);
	});
});
