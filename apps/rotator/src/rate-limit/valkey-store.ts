import { Redis, type RedisOptions } from 'ioredis';
import { isPositiveDuration } from '../validation.js';
import { computeGcraParameters } from './gcra.js';
import type { RateLimitDecision, RateLimitPolicy, RateLimitReason, RateLimitStore } from './store.js';

/**
 * Atomic GCRA check-and-consume script for Valkey/Redis using Valkey server time (`TIME`) so all
 * replicas share one authoritative clock. Mirrors `evaluateGcra` in `gcra.ts`.
 *
 * KEYS[1]: hash key storing `tat` (ms) and `paused_until` (ms) for a single host
 * ARGV[1]: emissionIntervalMs (number, periodMs / rate)
 * ARGV[2]: burstToleranceMs (number, (burst - 1) * emissionIntervalMs)
 * ARGV[3]: ttlGraceMs (number, extra expiry buffer so active keys do not vanish mid-window)
 *
 * Returns: { allowed (0|1), retryAfterMs, resetAtMs, remaining, reasonCode (0=allowed,1=rate_limit,2=host_paused) }
 */
export const GCRA_CONSUME_LUA = `
local key = KEYS[1]
local emission_ms = tonumber(ARGV[1])
local burst_tol_ms = tonumber(ARGV[2])
local ttl_grace_ms = tonumber(ARGV[3])
local eps = 1e-9

local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)

local raw_tat = redis.call('HGET', key, 'tat')
local raw_paused = redis.call('HGET', key, 'paused_until')
local stored_tat = raw_tat and tonumber(raw_tat) or 0
local paused_until = raw_paused and tonumber(raw_paused) or 0

if paused_until > now_ms then
	local retry_after = math.ceil(paused_until - now_ms)
	local reset_at = math.ceil(math.max(paused_until, stored_tat - burst_tol_ms))
	return { 0, retry_after, reset_at, 0, 2 }
end

local tat = stored_tat
if tat < now_ms then
	tat = now_ms
end

local allow_at = tat - burst_tol_ms
if now_ms + eps < allow_at then
	local retry_after = math.max(1, math.ceil(allow_at - now_ms))
	local reset_at = math.ceil(allow_at)
	return { 0, retry_after, reset_at, 0, 1 }
end

local new_tat = tat + emission_ms
local remaining = math.max(0, math.floor((now_ms + burst_tol_ms + emission_ms - new_tat) / emission_ms + eps))
local ttl_ms = math.max(1000, math.ceil(new_tat - now_ms + ttl_grace_ms))

redis.call('HSET', key, 'tat', string.format('%.6f', new_tat), 'paused_until', '0')
redis.call('PEXPIRE', key, ttl_ms)

return { 1, 0, math.ceil(new_tat), remaining, 0 }
`;

/**
 * Atomic per-host pause script for Valkey/Redis using Valkey server time (`TIME`).
 * Never shortens an already-longer pause.
 *
 * KEYS[1]: hash key for the host
 * ARGV[1]: durationMs
 * ARGV[2]: ttlGraceMs
 */
export const HOST_PAUSE_LUA = `
local key = KEYS[1]
local duration_ms = tonumber(ARGV[1])
local ttl_grace_ms = tonumber(ARGV[2])

local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)

local target_until = now_ms + duration_ms
local raw_paused = redis.call('HGET', key, 'paused_until')
local existing_paused = raw_paused and tonumber(raw_paused) or 0
local raw_tat = redis.call('HGET', key, 'tat')
local existing_tat = raw_tat and tonumber(raw_tat) or 0

if target_until > existing_paused then
	redis.call('HSET', key, 'paused_until', string.format('%.6f', target_until))
	local max_until = math.max(target_until, existing_tat)
	local ttl_ms = math.max(1000, math.ceil(max_until - now_ms + ttl_grace_ms))
	redis.call('PEXPIRE', key, ttl_ms)
end

return 1
`;

interface RotatorValkeyClient extends Redis {
	gcraConsume(
		key: string,
		emissionMs: string,
		burstToleranceMs: string,
		ttlGraceMs: string,
	): Promise<[number, number, number, number, number]>;
	gcraPause(key: string, durationMs: string, ttlGraceMs: string): Promise<number>;
}

export interface ValkeyRateLimitStoreOptions {
	/** Valkey/Redis URL (supports `valkey://`, `valkeys://`, `redis://`, `rediss://`). */
	readonly url?: string;
	/** Pre-configured ioredis client (caller retains ownership if `ownsClient` is false). */
	readonly client?: Redis;
	/** Prefix prepended to all host keys. Default: `'proxyloom:rotator:rl'`. */
	readonly keyPrefix?: string;
	/** Extra TTL buffer in milliseconds beyond `newTat - nowMs`. Default: 60_000. */
	readonly ttlGraceMs?: number;
	readonly redisOptions?: RedisOptions;
}

export function normalizeValkeyUrl(url: string): string {
	if (url.startsWith('valkeys://')) {
		return `rediss://${url.slice('valkeys://'.length)}`;
	}
	if (url.startsWith('valkey://')) {
		return `redis://${url.slice('valkey://'.length)}`;
	}
	return url;
}

const REASON_CODES: Record<number, RateLimitReason> = {
	0: 'allowed',
	1: 'rate_limit',
	2: 'host_paused',
};

export class ValkeyRateLimitStore implements RateLimitStore {
	private readonly client: RotatorValkeyClient;
	private readonly ownsClient: boolean;
	private readonly keyPrefix: string;
	private readonly ttlGraceMs: number;

	constructor(options: ValkeyRateLimitStoreOptions) {
		if (!options.client && !options.url) {
			throw new Error('ValkeyRateLimitStore requires either `url` or `client`');
		}
		this.keyPrefix = options.keyPrefix ?? 'proxyloom:rotator:rl';
		this.ttlGraceMs = options.ttlGraceMs ?? 60_000;

		let baseClient: Redis;
		if (options.client) {
			baseClient = options.client;
			this.ownsClient = false;
		} else {
			baseClient = new Redis(normalizeValkeyUrl(options.url ?? ''), {
				maxRetriesPerRequest: 3,
				enableReadyCheck: true,
				...options.redisOptions,
			});
			this.ownsClient = true;
		}

		// Register scripts via defineCommand so ioredis caches SHA-1 with EVALSHA and handles NOSCRIPT.
		baseClient.defineCommand('gcraConsume', {
			numberOfKeys: 1,
			lua: GCRA_CONSUME_LUA,
		});
		baseClient.defineCommand('gcraPause', {
			numberOfKeys: 1,
			lua: HOST_PAUSE_LUA,
		});

		this.client = baseClient as RotatorValkeyClient;
	}

	async checkAndConsume(key: string, policy: RateLimitPolicy, _nowMs?: number): Promise<RateLimitDecision> {
		const { emissionIntervalMs, burstToleranceMs } = computeGcraParameters(policy);
		const [allowedFlag, retryAfterMs, resetAtMs, remaining, reasonCode] = await this.client.gcraConsume(
			this.formatKey(key),
			String(emissionIntervalMs),
			String(burstToleranceMs),
			String(this.ttlGraceMs),
		);

		return {
			allowed: Number(allowedFlag) === 1,
			retryAfterMs: Number(retryAfterMs),
			resetAtMs: Number(resetAtMs),
			remaining: Number(remaining),
			reason: REASON_CODES[Number(reasonCode)] ?? 'rate_limit',
		};
	}

	async pause(key: string, durationMs: number, _nowMs?: number): Promise<void> {
		if (!isPositiveDuration(durationMs)) {
			return;
		}
		await this.client.gcraPause(this.formatKey(key), String(durationMs), String(this.ttlGraceMs));
	}

	async close(): Promise<void> {
		if (this.ownsClient) {
			await this.client.quit();
		}
	}

	private formatKey(key: string): string {
		return `${this.keyPrefix}:${key}`;
	}
}
