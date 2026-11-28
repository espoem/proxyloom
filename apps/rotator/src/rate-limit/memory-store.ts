import { systemClock, type Clock } from '../clock.js';
import { evaluateGcra, type GcraState } from './gcra.js';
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
		const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		if (!Number.isInteger(maxEntries) || maxEntries < 1) {
			throw new RangeError(`maxEntries must be a positive integer, got ${maxEntries}`);
		}
		const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
		if (!Number.isFinite(sweepIntervalMs) || sweepIntervalMs < 0) {
			throw new RangeError(`sweepIntervalMs must be a non-negative finite number, got ${sweepIntervalMs}`);
		}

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

		const { decision, nextState, stateChanged } = evaluateGcra(state, policy, nowMs);
		if (stateChanged) {
			this.writeEntry(key, nextState, nowMs);
		}
		return decision;
	}

	async pause(key: string, durationMs: number, nowMs: number = this.clock.now()): Promise<void> {
		if (!Number.isFinite(durationMs) || durationMs <= 0) {
			return;
		}
		const targetUntil = nowMs + durationMs;
		const existing = this.entries.get(key);
		if (!existing || isExpired(existing, nowMs)) {
			this.writeEntry(key, { tatMs: 0, pausedUntilMs: targetUntil }, nowMs);
			return;
		}
		if (targetUntil > existing.pausedUntilMs) {
			this.writeEntry(key, { tatMs: existing.tatMs, pausedUntilMs: targetUntil }, nowMs);
		}
	}

	async close(): Promise<void> {
		if (this.sweepTimer !== undefined) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = undefined;
		}
		this.entries.clear();
	}

	private writeEntry(key: string, state: GcraState, nowMs: number): void {
		if (this.entries.has(key)) {
			// Refresh insertion order so active keys are not evicted before idle ones.
			this.entries.delete(key);
			this.entries.set(key, state);
			return;
		}
		if (this.entries.size >= this.maxEntries) {
			this.sweep(nowMs);
		}
		while (this.entries.size >= this.maxEntries) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) {
				break;
			}
			this.entries.delete(oldestKey);
		}
		this.entries.set(key, state);
	}
}
