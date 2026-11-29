import { systemClock, type Clock } from '../clock.js';
import * as z from 'zod/mini';
import { isPositiveDuration, parseOrThrow } from '../validation.js';
import { computeGcraParameters, evaluateGcra, type GcraState } from './gcra.js';
import type { RateLimitDecision, RateLimitPolicy, RateLimitStore } from './store.js';

export interface InMemoryRateLimitStoreOptions {
	/** Maximum number of distinct host entries kept in memory. Default: 10_000. */
	readonly maxEntries?: number;
	/** Periodic sweep interval in milliseconds (0 disables the background timer). Default: 60_000. */
	readonly sweepIntervalMs?: number;
	/** Clock used by the periodic sweep timer and as fallback when `nowMs` is omitted. */
	readonly clock?: Clock;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const storeOptionsSchema = z.object({
	maxEntries: z.int().check(z.gte(1, { error: 'must be a positive integer' })),
	sweepIntervalMs: z.number().check(z.gte(0, { error: 'must be a non-negative finite number' })),
});
const EMPTY_STATE: GcraState = { tatMs: 0, pausedUntilMs: 0 };

function isExpired(entry: GcraState, nowMs: number): boolean {
	return entry.tatMs <= nowMs && entry.pausedUntilMs <= nowMs;
}

export class InMemoryRateLimitStore implements RateLimitStore {
	private readonly entries = new Map<string, GcraState>();
	private readonly maxEntries: number;
	private readonly clock: Clock;
	private sweepTimer: ReturnType<typeof setInterval> | undefined;

	constructor(options: InMemoryRateLimitStoreOptions = {}) {
		const { maxEntries, sweepIntervalMs } = parseOrThrow(
			storeOptionsSchema,
			{
				maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
				sweepIntervalMs: options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS,
			},
			'Invalid InMemoryRateLimitStore options',
		);

		this.maxEntries = maxEntries;
		this.clock = options.clock ?? systemClock;

		if (sweepIntervalMs > 0) {
			this.sweepTimer = setInterval(() => {
				this.sweep(this.clock.now());
			}, sweepIntervalMs);
			this.sweepTimer.unref();
		}
	}

	get size(): number {
		return this.entries.size;
	}

	/** Drops entries whose TAT and host pause are both in the past at `nowMs`. */
	sweep(nowMs: number = this.clock.now()): number {
		let evicted = 0;
		for (const [key, entry] of this.entries) {
			if (isExpired(entry, nowMs)) {
				this.entries.delete(key);
				evicted += 1;
			}
		}
		return evicted;
	}

	async checkAndConsume(
		key: string,
		policy: RateLimitPolicy,
		nowMs: number = this.clock.now(),
	): Promise<RateLimitDecision> {
		const existing = this.entries.get(key);
		const state = existing && !isExpired(existing, nowMs) ? existing : EMPTY_STATE;
		if (existing && state === EMPTY_STATE) {
			this.entries.delete(key);
		}

		if (state === EMPTY_STATE && !this.hasRoomForNewKey(nowMs)) {
			// Refuse rather than evict: evicting live entries would let a client reset another host's budget.
			const { emissionIntervalMs } = computeGcraParameters(policy);
			return {
				allowed: false,
				retryAfterMs: Math.max(1, Math.ceil(emissionIntervalMs)),
				resetAtMs: Math.ceil(nowMs + emissionIntervalMs),
				remaining: 0,
				reason: 'rate_limit',
			};
		}

		const { decision, nextState, stateChanged } = evaluateGcra(state, policy, nowMs);
		if (stateChanged) {
			this.writeEntry(key, nextState);
		}
		return decision;
	}

	async pause(key: string, durationMs: number, nowMs: number = this.clock.now()): Promise<void> {
		if (!isPositiveDuration(durationMs)) {
			return;
		}
		const targetUntil = nowMs + durationMs;
		const existing = this.entries.get(key);
		if (!existing || isExpired(existing, nowMs)) {
			if (existing) {
				this.entries.delete(key);
			}
			// At capacity a pause for a new key is dropped: that host is refused by `checkAndConsume` anyway.
			if (this.hasRoomForNewKey(nowMs)) {
				this.writeEntry(key, { tatMs: 0, pausedUntilMs: targetUntil });
			}
			return;
		}
		if (targetUntil > existing.pausedUntilMs) {
			this.writeEntry(key, { tatMs: existing.tatMs, pausedUntilMs: targetUntil });
		}
	}

	async close(): Promise<void> {
		if (this.sweepTimer !== undefined) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = undefined;
		}
		this.entries.clear();
	}

	/** True when a new key fits, sweeping expired entries first; live entries are never evicted. */
	private hasRoomForNewKey(nowMs: number): boolean {
		if (this.entries.size < this.maxEntries) {
			return true;
		}
		this.sweep(nowMs);
		return this.entries.size < this.maxEntries;
	}

	private writeEntry(key: string, state: GcraState): void {
		// Delete first so an active key moves to the end of the iteration order the sweep walks.
		this.entries.delete(key);
		this.entries.set(key, state);
	}
}
