import { metrics as otelMetrics, type Attributes, type Meter, type ObservableResult } from '@opentelemetry/api';
import {
	ATTR_HTTP_RESPONSE_STATUS_CODE,
	ATTR_SERVER_ADDRESS,
	ATTR_SERVER_PORT,
} from '@opentelemetry/semantic-conventions';
import { CIRCUIT_STATE_VALUE } from './circuit-breaker.js';
import type { UpstreamPool } from './upstream-pool.js';

export type RequestOutcome =
	| 'ok'
	| 'throttled'
	| 'upstream_error'
	| 'target_error'
	| 'no_upstream'
	| 'bad_request'
	| 'forbidden';

export type ThrottleReason = 'rate_limit' | 'host_paused';

export interface RecordRequestMetricInput {
	readonly serverAddress: string;
	readonly serverPort?: number;
	readonly upstream: string;
	readonly outcome: RequestOutcome;
	readonly statusCode?: number;
}

export interface RecordThrottledMetricInput {
	readonly serverAddress: string;
	readonly serverPort?: number;
	readonly reason: ThrottleReason;
}

export interface RotatorMetrics {
	recordRequest(input: RecordRequestMetricInput): void;
	recordThrottled(input: RecordThrottledMetricInput): void;
	recordRotation(upstream: string): void;
	dispose(): void;
}

export interface CreateRotatorMetricsOptions {
	readonly meter?: Meter;
	readonly pool: UpstreamPool;
}

export const ROTATOR_METER_NAME = '@proxyloom/rotator';

export function createRotatorMetrics(options: CreateRotatorMetricsOptions): RotatorMetrics {
	const meter = options.meter ?? otelMetrics.getMeter(ROTATOR_METER_NAME);

	const requestsCounter = meter.createCounter('rotator.requests', {
		description: 'Total proxy requests handled by the rotator.',
		unit: '{request}',
	});

	const throttledCounter = meter.createCounter('rotator.throttled', {
		description: 'Total proxy requests delayed or rejected by per-host GCRA or Retry-After pauses.',
		unit: '{request}',
	});

	const rotationsCounter = meter.createCounter('rotator.upstream.rotations', {
		description: 'Total upstream proxy switches across the pool.',
		unit: '{rotation}',
	});

	const breakerStateGauge = meter.createObservableGauge('rotator.breaker.state', {
		description: 'Circuit breaker state per upstream (0 = closed, 1 = half-open, 2 = open).',
		unit: '1',
	});

	const observeBreakers = (result: ObservableResult): void => {
		for (const snapshot of options.pool.getSnapshots()) {
			result.observe(CIRCUIT_STATE_VALUE[snapshot.state], {
				'rotator.upstream': snapshot.id,
			});
		}
	};
	breakerStateGauge.addCallback(observeBreakers);

	return {
		recordRequest(input) {
			const attributes: Attributes = {
				[ATTR_SERVER_ADDRESS]: input.serverAddress,
				'rotator.upstream': input.upstream,
				'rotator.outcome': input.outcome,
			};
			if (input.serverPort !== undefined) {
				attributes[ATTR_SERVER_PORT] = input.serverPort;
			}
			if (input.statusCode !== undefined) {
				attributes[ATTR_HTTP_RESPONSE_STATUS_CODE] = input.statusCode;
			}
			requestsCounter.add(1, attributes);
		},

		recordThrottled(input) {
			const attributes: Attributes = {
				[ATTR_SERVER_ADDRESS]: input.serverAddress,
				'rotator.throttle.reason': input.reason,
			};
			if (input.serverPort !== undefined) {
				attributes[ATTR_SERVER_PORT] = input.serverPort;
			}
			throttledCounter.add(1, attributes);
		},

		recordRotation(upstream) {
			rotationsCounter.add(1, {
				'rotator.upstream': upstream,
			});
		},

		dispose() {
			breakerStateGauge.removeCallback(observeBreakers);
		},
	};
}
