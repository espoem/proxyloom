import * as z from 'zod/mini';
import type { BackoffPolicy } from './backoff.js';
import { DEFAULT_BACKOFF_POLICY } from './backoff.js';
import { normalizeHost } from './destination-policy.js';
import { rateLimitPolicySchema, type RateLimitPolicy } from './rate-limit/store.js';
import { sanitizeUpstreamUrl } from './upstream-pool.js';
import { boundedInt, parseOrThrow } from './validation.js';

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
const RATE_SPEC_HINT = 'expected "<number>/<s|m|h>" with optional ":burst=<int>" (e.g. "1/s" or "10/m:burst=3")';

/** `<rate>/<unit>[:burst=<n>]` text, decoded into a `RateLimitPolicy` and validated as one. */
function rateSpecSchema(defaultBurst: number) {
	const decoded = z.pipe(
		z.string().check(z.trim(), z.regex(RATE_SPEC_RE, { error: RATE_SPEC_HINT })),
		z.transform((text): RateLimitPolicy => {
			const match = RATE_SPEC_RE.exec(text);
			return {
				rate: Number(match?.[1]),
				periodMs: PERIOD_MS_BY_UNIT[(match?.[2] ?? '').toLowerCase()] ?? Number.NaN,
				burst: match?.[3] !== undefined ? Number(match[3]) : defaultBurst,
			};
		}),
	);
	return z.pipe(decoded, rateLimitPolicySchema);
}

/** `label` names the variable in the error; the rate text itself is never echoed. */
export function parseRateSpec(spec: string, defaultBurst = 1, label = 'Invalid rate spec'): RateLimitPolicy {
	return parseOrThrow(rateSpecSchema(defaultBurst), spec, label);
}

/** One `ROTATOR_RATE` entry, `<host>=<rate>`. A `host:port` key is refused: a rate covers all ports of the host. */
function hostRateEntrySchema(defaultBurst: number) {
	return z.pipe(
		z.pipe(
			z
				.string()
				.check(z.trim(), z.regex(/^[^=]+=.+$/, { error: 'expected "<host>=<rate>" (e.g. "nrpzs.uzis.cz=1/s")' })),
			z.transform((entry) => {
				const eqIndex = entry.indexOf('=');
				return { host: entry.slice(0, eqIndex).trim(), spec: entry.slice(eqIndex + 1).trim() };
			}),
		),
		z.object({
			host: z.string().check(
				z.refine((host) => !/[\s\p{Cc}]/u.test(host), {
					error: 'a host must not contain whitespace or control characters',
				}),
				z.refine((host) => !/^(\[[^\]]+\]|[^:]+):(\d+)$/.test(host), {
					error: 'a rate applies to the host across all ports, so omit the port',
				}),
			),
			spec: rateSpecSchema(defaultBurst),
		}),
	);
}

export function parseHostRates(raw: string | undefined, defaultBurst = 1): Map<string, RateLimitPolicy> {
	const map = new Map<string, RateLimitPolicy>();
	if (!raw || raw.trim() === '') {
		return map;
	}

	const entrySchema = hostRateEntrySchema(defaultBurst);
	for (const [index, part] of raw.split(',').entries()) {
		const entry = part.trim();
		if (!entry) {
			continue;
		}
		const { host, spec } = parseOrThrow(entrySchema, entry, `Invalid ROTATOR_RATE entry at index ${index}`);
		map.set(normalizeHost(host), spec);
	}

	return map;
}

/** Reads `name` from `env`, trimmed; a missing or blank variable yields `fallback`, anything else must satisfy `schema`. */
function readEnv<T extends z.ZodMiniType, F>(
	env: NodeJS.ProcessEnv,
	name: string,
	schema: T,
	fallback: F,
): z.output<T> | F {
	const raw = env[name]?.trim();
	if (!raw) {
		return fallback;
	}
	return parseOrThrow(schema, raw, `Invalid ${name}`);
}

/** Decimal digits only, then bounded: rejects signs, decimals, exponents and hex before `Number` sees them. */
function intEnvSchema(min: number, max: number) {
	return z.pipe(
		z.pipe(z.string().check(z.regex(/^\d+$/, { error: 'must be a non-negative integer' })), z.transform(Number)),
		boundedInt(min, max),
	);
}

const booleanEnvSchema = z.pipe(
	z.pipe(
		z.string().check(z.toLowerCase()),
		z.enum(['true', '1', 'false', '0'], { error: 'must be "true" or "false"' }),
	),
	z.transform((value) => value === 'true' || value === '1'),
);

const rateLimitModeSchema = z.pipe(
	z.string().check(z.toLowerCase()),
	z.enum(['wait', 'reject'], { error: 'must be "wait" or "reject"' }),
);

const valkeyUrlSchema = z.url({
	protocol: /^(redis|rediss|valkey|valkeys)$/,
	error: 'expected a redis:, rediss:, valkey: or valkeys: URL',
});

const nonEmptyEnvSchema = z.string().check(z.minLength(1));

function resolveUpstreams(env: NodeJS.ProcessEnv): string[] {
	const rawUpstreams = env['ROTATOR_UPSTREAMS']?.trim();
	if (rawUpstreams) {
		const urls: string[] = [];
		for (const [index, entry] of rawUpstreams.split(',').entries()) {
			const url = entry.trim();
			if (url.length > 0) {
				sanitizeUpstreamUrl(url, index);
				urls.push(url);
			}
		}
		return urls;
	}

	const apifyHost = env['APIFY_PROXY_HOSTNAME']?.trim();
	const apifyPassword = env['APIFY_PROXY_PASSWORD']?.trim();
	if (apifyHost || apifyPassword) {
		if (!apifyHost || !apifyPassword) {
			throw new RangeError(
				'Incomplete Apify Proxy configuration: both APIFY_PROXY_HOSTNAME and APIFY_PROXY_PASSWORD must be set',
			);
		}
		const apifyPort = readEnv(env, 'APIFY_PROXY_PORT', intEnvSchema(1, 65_535), 8000);
		const apifyUsername = env['APIFY_PROXY_USERNAME']?.trim() || 'auto';
		const url = `http://${encodeURIComponent(apifyUsername)}:${encodeURIComponent(apifyPassword)}@${apifyHost}:${apifyPort}`;
		sanitizeUpstreamUrl(url, 0);
		return [url];
	}

	return [];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RotatorConfig {
	const host = readEnv(env, 'ROTATOR_HOST', nonEmptyEnvSchema, '127.0.0.1');
	const port = readEnv(env, 'ROTATOR_PORT', intEnvSchema(0, 65_535), 8080);
	const defaultBurst = readEnv(env, 'ROTATOR_DEFAULT_BURST', intEnvSchema(1, 10_000), 1);
	const defaultRateRaw = env['ROTATOR_DEFAULT_RATE']?.trim() || '5/s';
	const defaultRate = parseRateSpec(defaultRateRaw, defaultBurst, 'Invalid ROTATOR_DEFAULT_RATE');
	const hostRates = parseHostRates(env['ROTATOR_RATE'], defaultBurst);
	const upstreams = resolveUpstreams(env);
	const allowDirectWhenEmpty = readEnv(env, 'ROTATOR_ALLOW_DIRECT', booleanEnvSchema, true);
	const allowPrivateTargets = readEnv(env, 'ROTATOR_ALLOW_PRIVATE_TARGETS', booleanEnvSchema, false);

	const rateLimitMode: RateLimitMode = readEnv(env, 'ROTATOR_RATE_LIMIT_MODE', rateLimitModeSchema, 'wait');
	const maxWaitMs = readEnv(env, 'ROTATOR_MAX_WAIT_MS', intEnvSchema(0, 300_000), 30_000);
	// The schema's messages never echo the URL, so credentials in it cannot reach the error text.
	const valkeyUrl = readEnv(env, 'ROTATOR_VALKEY_URL', valkeyUrlSchema, undefined);

	const breakerFailureThreshold = readEnv(env, 'ROTATOR_BREAKER_FAILURE_THRESHOLD', intEnvSchema(1, 1_000), 5);
	const breakerCooldownMs = readEnv(env, 'ROTATOR_BREAKER_COOLDOWN_MS', intEnvSchema(100, 3_600_000), 30_000);
	const backoff: BackoffPolicy = {
		baseDelayMs: readEnv(env, 'ROTATOR_BACKOFF_BASE_MS', intEnvSchema(0, 60_000), DEFAULT_BACKOFF_POLICY.baseDelayMs),
		maxDelayMs: readEnv(env, 'ROTATOR_BACKOFF_MAX_MS', intEnvSchema(0, 300_000), DEFAULT_BACKOFF_POLICY.maxDelayMs),
		maxAttempts: readEnv(env, 'ROTATOR_BACKOFF_MAX_ATTEMPTS', intEnvSchema(0, 20), DEFAULT_BACKOFF_POLICY.maxAttempts),
	};
	const requestTimeoutMs = readEnv(env, 'ROTATOR_REQUEST_TIMEOUT_MS', intEnvSchema(100, 300_000), 30_000);

	return {
		host,
		port,
		upstreams,
		allowDirectWhenEmpty,
		allowPrivateTargets,
		defaultRate,
		hostRates,
		rateLimitMode,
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
	const safeUpstreams = config.upstreams.map((url, index) => sanitizeUpstreamUrl(url, index));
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
