import { CircuitBreaker, type CircuitBreakerOptions, type CircuitState } from './circuit-breaker.js';
import * as z from 'zod/mini';
import { systemClock, type Clock } from './clock.js';
import { parseOrThrow } from './validation.js';

/** An absolute `http:` or `https:` URL, userinfo allowed. */
const upstreamUrlSchema = z.url({ protocol: /^https?$/, error: 'expected an http: or https: URL' });
const healthAlphaSchema = z
	.number()
	.check(z.gt(0, { error: 'must be in (0, 1]' }), z.lte(1, { error: 'must be in (0, 1]' }));

/**
 * Reduces an upstream URL to its `scheme://host:port` origin. The error for an unparsable URL carries only the
 * upstream's index in `ROTATOR_UPSTREAMS`: neither the message nor a `cause` may hold any part of the raw URL.
 */
export function sanitizeUpstreamUrl(rawUrl: string, index: number): string {
	// The schema's messages never echo the input, and this wrapper discards its issues entirely.
	if (!z.safeParse(upstreamUrlSchema, rawUrl).success) {
		throw new RangeError(`Invalid upstream URL at ROTATOR_UPSTREAMS index ${index}`);
	}
	return new URL(rawUrl).origin;
}

export interface UpstreamHandle {
	/** Sanitized upstream identifier safe for logs, metrics, and health endpoints (never includes credentials). */
	readonly id: string;
	/** Full upstream URL including credentials when configured; must never be logged. */
	readonly url: string;
}

export interface UpstreamSnapshot {
	readonly id: string;
	readonly state: CircuitState;
	readonly healthScore: number;
	readonly successes: number;
	readonly failures: number;
}

export interface UpstreamAcquisition {
	readonly upstream: UpstreamHandle;
	/** True when this acquisition switched to a different upstream than the previous acquisition. */
	readonly rotated: boolean;
	/** Breaker state generation token captured at acquisition time; pass back when recording outcomes. */
	readonly token: number;
}

export interface UpstreamPoolOptions {
	readonly clock?: Clock;
	readonly breaker?: Omit<CircuitBreakerOptions, 'clock' | 'onStateChange'>;
	/** EWMA smoothing factor in (0, 1] for upstream health score updates. Default: 0.2. */
	readonly healthAlpha?: number;
	readonly onBreakerStateChange?: (upstreamId: string, from: CircuitState, to: CircuitState) => void;
}

interface UpstreamRecord {
	readonly id: string;
	readonly url: string;
	readonly breaker: CircuitBreaker;
	healthScore: number;
	successes: number;
	failures: number;
}

export class UpstreamPool {
	private readonly records: UpstreamRecord[] = [];
	private readonly byId = new Map<string, UpstreamRecord>();
	private readonly healthAlpha: number;
	private nextIndex = 0;
	private lastAcquiredId: string | undefined;

	constructor(upstreamUrls: readonly string[], options: UpstreamPoolOptions = {}) {
		const healthAlpha = options.healthAlpha ?? 0.2;
		parseOrThrow(healthAlphaSchema, healthAlpha, 'Invalid UpstreamPool healthAlpha');
		this.healthAlpha = healthAlpha;

		const clock = options.clock ?? systemClock;
		const seenOrigins = new Map<string, number>();

		for (const [index, rawUrl] of upstreamUrls.entries()) {
			const trimmed = rawUrl.trim();
			if (!trimmed) {
				continue;
			}
			const origin = sanitizeUpstreamUrl(trimmed, index);
			const count = (seenOrigins.get(origin) ?? 0) + 1;
			seenOrigins.set(origin, count);
			const id = count === 1 ? origin : `${origin}#${count}`;

			const breaker = new CircuitBreaker({
				...options.breaker,
				clock,
				onStateChange: options.onBreakerStateChange
					? (from, to) => options.onBreakerStateChange?.(id, from, to)
					: undefined,
			});

			const record: UpstreamRecord = {
				id,
				url: trimmed,
				breaker,
				healthScore: 1,
				successes: 0,
				failures: 0,
			};
			this.records.push(record);
			this.byId.set(id, record);
		}
	}

	get size(): number {
		return this.records.length;
	}

	/**
	 * Round-robin acquisition across eligible upstreams (closed breakers or half-open breakers with
	 * an available probe slot). Returns `undefined` when the pool is empty or every upstream is open.
	 */
	acquire(excludeIds?: ReadonlySet<string>): UpstreamAcquisition | undefined {
		const count = this.records.length;
		if (count === 0) {
			return undefined;
		}

		for (let offset = 0; offset < count; offset += 1) {
			const index = (this.nextIndex + offset) % count;
			const candidate = this.records[index];
			if (!candidate || excludeIds?.has(candidate.id)) {
				continue;
			}
			const token = candidate.breaker.acquire();
			if (token !== undefined) {
				this.nextIndex = (index + 1) % count;
				const rotated = this.lastAcquiredId !== undefined && this.lastAcquiredId !== candidate.id;
				this.lastAcquiredId = candidate.id;
				return {
					upstream: { id: candidate.id, url: candidate.url },
					rotated,
					token,
				};
			}
		}

		return undefined;
	}

	recordSuccess(upstreamId: string, token: number): void {
		const record = this.byId.get(upstreamId);
		if (!record) {
			return;
		}
		if (!record.breaker.recordSuccess(token)) {
			return;
		}
		record.successes += 1;
		record.healthScore = record.healthScore * (1 - this.healthAlpha) + this.healthAlpha;
	}

	recordFailure(upstreamId: string, token: number): void {
		const record = this.byId.get(upstreamId);
		if (!record) {
			return;
		}
		if (!record.breaker.recordFailure(token)) {
			return;
		}
		record.failures += 1;
		record.healthScore = record.healthScore * (1 - this.healthAlpha);
	}

	releaseProbe(upstreamId: string, token: number): void {
		this.byId.get(upstreamId)?.breaker.releaseProbe(token);
	}

	getSnapshots(): UpstreamSnapshot[] {
		return this.records.map((record) => ({
			id: record.id,
			state: record.breaker.getState(),
			healthScore: record.healthScore,
			successes: record.successes,
			failures: record.failures,
		}));
	}
}
