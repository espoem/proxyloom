import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { createRotatorMetrics } from './metrics.js';
import { UpstreamPool } from './upstream-pool.js';

class TestMetricReader extends MetricReader {
	protected override async onForceFlush(): Promise<void> {}
	protected override async onShutdown(): Promise<void> {}
}

describe('createRotatorMetrics', () => {
	it('records requests, throttles, rotations, and observable breaker state', async () => {
		const reader = new TestMetricReader();
		const provider = new MeterProvider({ readers: [reader] });
		const meter = provider.getMeter('test-rotator');

		let nowMs = 1_000;
		const pool = new UpstreamPool(['http://u1.local:8080', 'http://u2.local:8080'], {
			clock: { now: () => nowMs },
			breaker: { failureThreshold: 1, cooldownMs: 5_000 },
		});

		const metrics = createRotatorMetrics({ meter, pool });

		metrics.recordRequest({
			serverAddress: 'nrpzs.uzis.cz',
			serverPort: 443,
			upstream: 'http://u1.local:8080',
			outcome: 'ok',
			statusCode: 200,
		});
		metrics.recordThrottled({
			serverAddress: 'nrpzs.uzis.cz',
			serverPort: 443,
			reason: 'rate_limit',
		});
		metrics.recordRotation('http://u2.local:8080');

		// Trip u1 to open; u2 stays closed.
		const u1 = pool.acquire();
		pool.recordFailure('http://u1.local:8080', u1!.token);

		const { resourceMetrics } = await reader.collect();
		const scopeMetrics = resourceMetrics.scopeMetrics[0]?.metrics ?? [];
		const byName = new Map(scopeMetrics.map((m) => [m.descriptor.name, m]));

		const reqMetric = byName.get('rotator.requests');
		expect(reqMetric?.dataPoints).toEqual([
			expect.objectContaining({
				value: 1,
				attributes: {
					'server.address': 'nrpzs.uzis.cz',
					'server.port': 443,
					'rotator.upstream': 'http://u1.local:8080',
					'rotator.outcome': 'ok',
					'http.response.status_code': 200,
				},
			}),
		]);

		const throttledMetric = byName.get('rotator.throttled');
		expect(throttledMetric?.dataPoints).toEqual([
			expect.objectContaining({
				value: 1,
				attributes: {
					'server.address': 'nrpzs.uzis.cz',
					'server.port': 443,
					'rotator.throttle.reason': 'rate_limit',
				},
			}),
		]);

		const rotationsMetric = byName.get('rotator.upstream.rotations');
		expect(rotationsMetric?.dataPoints).toEqual([
			expect.objectContaining({
				value: 1,
				attributes: {
					'rotator.upstream': 'http://u2.local:8080',
				},
			}),
		]);

		const breakerMetric = byName.get('rotator.breaker.state');
		expect(breakerMetric?.dataPoints).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ value: 2, attributes: { 'rotator.upstream': 'http://u1.local:8080' } }),
				expect.objectContaining({ value: 0, attributes: { 'rotator.upstream': 'http://u2.local:8080' } }),
			]),
		);

		// Advance past cooldown -> u1 enters half-open (value 1).
		nowMs += 5_000;
		const second = await reader.collect();
		const secondBreaker = second.resourceMetrics.scopeMetrics[0]?.metrics.find(
			(m) => m.descriptor.name === 'rotator.breaker.state',
		);
		expect(secondBreaker?.dataPoints).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ value: 1, attributes: { 'rotator.upstream': 'http://u1.local:8080' } }),
				expect.objectContaining({ value: 0, attributes: { 'rotator.upstream': 'http://u2.local:8080' } }),
			]),
		);

		metrics.dispose();
		await provider.shutdown();
	});
});
