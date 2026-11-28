import type { BackoffPolicy } from './backoff.js';
import { DEFAULT_BACKOFF_POLICY } from './backoff.js';
import { normalizeBucketKey, normalizeHost } from './destination-policy.js';
import type { RateLimitPolicy } from './rate-limit/store.js';
import { sanitizeUpstreamUrl } from './upstream-pool.js';

export type RateLimitMode = 'wait' | 'reject';

export interface RotatorConfig {
	readonly host: string;
	readonly port: number;
	readonly upstreams: readonly string[];
	readonly allowDirectWhenEmpty: boolean;
	readonly allowPrivateTargets: boolean;
	readonly defaultRate: RateLimitPolicy;
	readonly hostRates: ReadonlyMap<string, RateLimitPolicy>;
	readonly rateLimitMode: RateLimitMode;
	readonly maxWaitMs: number;
	readonly valkeyUrl: string | undefined;
	readonly breakerFailureThreshold: number;
	readonly breakerCooldownMs: number;
	readonly backoff: BackoffPolicy;
	readonly requestTimeoutMs: number;
}

const PERIOD_MS_BY_UNIT: Record<string, number> = {
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
};

const RATE_SPEC_RE = /^(\d+(?:\.\d+)?)\/([smh])(?::burst=(\d+))?$/i;

export function parseRateSpec(spec: string, defaultBurst = 1): RateLimitPolicy {
	const trimmed = spec.trim();
	const match = RATE_SPEC_RE.exec(trimmed);
	if (!match) {
		throw new RangeError(
			`Invalid rate spec "${spec}"; expected "<number>/<s|m|h>" with optional ":burst=<int>" (e.g. "1/s" or "10/m:burst=3")`,
		);
	}
	const rate = Number(match[1]);
	const unit = (match[2] ?? '').toLowerCase();
	const periodMs = PERIOD_MS_BY_UNIT[unit];
	const burst = match[3] !== undefined ? Number(match[3]) : defaultBurst;

	if (!Number.isFinite(rate) || rate <= 0) {
		throw new RangeError(`Rate must be positive in "${spec}"`);
	}
	if (periodMs === undefined) {
		throw new RangeError(`Unsupported rate period unit "${unit}" in "${spec}"`);
	}
	if (!Number.isInteger(burst) || burst < 1) {
		throw new RangeError(`Burst must be a positive integer in "${spec}"`);
	}

	return { rate, periodMs, burst };
}

export function parseHostRates(raw: string | undefined, defaultBurst = 1): Map<string, RateLimitPolicy> {
	const map = new Map<string, RateLimitPolicy>();
	if (!raw || raw.trim() === '') {
		return map;
	}

	for (const part of raw.split(',')) {
		const entry = part.trim();
		if (!entry) {
			continue;
		}
		const eqIndex = entry.indexOf('=');
		if (eqIndex <= 0 || eqIndex === entry.length - 1) {
			throw new RangeError(
				`Invalid ROTATOR_RATE entry "${entry}"; expected "<host>=<rate>" (e.g. "nrpzs.uzis.cz=1/s")`,
			);
		}
		const rawHost = entry.slice(0, eqIndex).trim();
		const spec = entry.slice(eqIndex + 1).trim();
		let host: string;
		const portMatch = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rawHost);
		if (portMatch?.[1] && portMatch[2]) {
			host = normalizeBucketKey(portMatch[1], Number(portMatch[2]));
		} else {
			host = normalizeHost(rawHost);
		}
		map.set(host, parseRateSpec(spec, defaultBurst));
	}

	return map;
}

function parseIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
	const raw = env[name]?.trim();
	if (!raw) {
		return fallback;
	}
	if (!/^\d+$/.test(raw)) {
		throw new RangeError(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new RangeError(`${name} must be between ${min} and ${max}, got ${value}`);
	}
	return value;
}

function parseBooleanEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
	const raw = env[name]?.trim().toLowerCase();
	if (!raw) {
		return fallback;
	}
	if (raw === 'true' || raw === '1') {
		return true;
	}
	if (raw === 'false' || raw === '0') {
		return false;
	}
	throw new RangeError(`${name} must be "true" or "false", got "${env[name]}"`);
}

function resolveUpstreams(env: NodeJS.ProcessEnv): string[] {
	const rawUpstreams = env['ROTATOR_UPSTREAMS']?.trim();
	if (rawUpstreams) {
		const urls = rawUpstreams
			.split(',')
			.map((u) => u.trim())
			.filter((u) => u.length > 0);
		for (const url of urls) {
			sanitizeUpstreamUrl(url);
		}
		return urls;
	}

	const apifyHost = env['APIFY_PROXY_HOSTNAME']?.trim();
	const apifyPassword = env['APIFY_PROXY_PASSWORD']?.trim();
	const apifyPortRaw = env['APIFY_PROXY_PORT']?.trim();
	if (apifyHost || apifyPassword) {
		if (!apifyHost || !apifyPassword) {
			throw new RangeError(
				'Incomplete Apify Proxy configuration: both APIFY_PROXY_HOSTNAME and APIFY_PROXY_PASSWORD must be set',
			);
		}
		const apifyPort = apifyPortRaw ? parseIntEnv(env, 'APIFY_PROXY_PORT', 8000, 1, 65_535) : 8000;
		const apifyUsername = env['APIFY_PROXY_USERNAME']?.trim() || 'auto';
		const url = `http://${encodeURIComponent(apifyUsername)}:${encodeURIComponent(apifyPassword)}@${apifyHost}:${apifyPort}`;
		sanitizeUpstreamUrl(url);
		return [url];
	}

	return [];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RotatorConfig {
	const host = env['ROTATOR_HOST']?.trim() || '127.0.0.1';
	const port = parseIntEnv(env, 'ROTATOR_PORT', 8080, 0, 65_535);
	const defaultBurst = parseIntEnv(env, 'ROTATOR_DEFAULT_BURST', 1, 1, 10_000);
	const defaultRateRaw = env['ROTATOR_DEFAULT_RATE']?.trim() || '5/s';
	const defaultRate = parseRateSpec(defaultRateRaw, defaultBurst);
	const hostRates = parseHostRates(env['ROTATOR_RATE'], defaultBurst);
	const upstreams = resolveUpstreams(env);
	const allowDirectWhenEmpty = parseBooleanEnv(env, 'ROTATOR_ALLOW_DIRECT', true);
	const allowPrivateTargets = parseBooleanEnv(env, 'ROTATOR_ALLOW_PRIVATE_TARGETS', false);

	const rawMode = env['ROTATOR_RATE_LIMIT_MODE']?.trim().toLowerCase() || 'wait';
	if (rawMode !== 'wait' && rawMode !== 'reject') {
		throw new RangeError(`ROTATOR_RATE_LIMIT_MODE must be "wait" or "reject", got "${rawMode}"`);
	}

	const maxWaitMs = parseIntEnv(env, 'ROTATOR_MAX_WAIT_MS', 30_000, 0, 300_000);
	const valkeyUrl = env['ROTATOR_VALKEY_URL']?.trim() || undefined;
	if (valkeyUrl) {
		let parsed: URL;
		try {
			parsed = new URL(valkeyUrl);
		} catch (error) {
			throw new RangeError(`Invalid ROTATOR_VALKEY_URL`, { cause: error });
		}
		if (!['redis:', 'rediss:', 'valkey:', 'valkeys:'].includes(parsed.protocol)) {
			throw new RangeError(
				`Unsupported ROTATOR_VALKEY_URL protocol "${parsed.protocol}"; expected redis:, rediss:, valkey:, or valkeys:`,
			);
		}
	}

	const breakerFailureThreshold = parseIntEnv(env, 'ROTATOR_BREAKER_FAILURE_THRESHOLD', 5, 1, 1_000);
	const breakerCooldownMs = parseIntEnv(env, 'ROTATOR_BREAKER_COOLDOWN_MS', 30_000, 100, 3_600_000);
	const backoff: BackoffPolicy = {
		baseDelayMs: parseIntEnv(env, 'ROTATOR_BACKOFF_BASE_MS', DEFAULT_BACKOFF_POLICY.baseDelayMs, 0, 60_000),
		maxDelayMs: parseIntEnv(env, 'ROTATOR_BACKOFF_MAX_MS', DEFAULT_BACKOFF_POLICY.maxDelayMs, 0, 300_000),
		maxAttempts: parseIntEnv(env, 'ROTATOR_BACKOFF_MAX_ATTEMPTS', DEFAULT_BACKOFF_POLICY.maxAttempts, 0, 20),
	};
	const requestTimeoutMs = parseIntEnv(env, 'ROTATOR_REQUEST_TIMEOUT_MS', 30_000, 100, 300_000);

	return {
		host,
		port,
		upstreams,
		allowDirectWhenEmpty,
		allowPrivateTargets,
		defaultRate,
		hostRates,
		rateLimitMode: rawMode,
		maxWaitMs,
		valkeyUrl,
		breakerFailureThreshold,
		breakerCooldownMs,
		backoff,
		requestTimeoutMs,
	};
}

function redactUrl(rawUrl: string): string {
	const parsed = new URL(rawUrl);
	return `${parsed.protocol}//${parsed.host}`;
}

export function formatSafeConfigSummary(config: RotatorConfig): string {
	const safeUpstreams = config.upstreams.map((url) => sanitizeUpstreamUrl(url));
	const safeValkey = config.valkeyUrl ? redactUrl(config.valkeyUrl) : 'in-memory';
	return JSON.stringify({
		listen: `${config.host}:${config.port}`,
		upstreams: safeUpstreams,
		allowDirectWhenEmpty: config.allowDirectWhenEmpty,
		allowPrivateTargets: config.allowPrivateTargets,
		rateLimitStore: safeValkey,
		rateLimitMode: config.rateLimitMode,
		defaultRate: config.defaultRate,
		hostRateCount: config.hostRates.size,
	});
}
