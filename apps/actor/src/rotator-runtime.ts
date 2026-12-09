import {
	createRotatorProxyServer,
	createStderrLogger,
	formatSafeConfigSummary,
	InMemoryRateLimitStore,
	loadConfig,
	ValkeyRateLimitStore,
	type RateLimitStore,
} from '@proxyloom/rotator';

export interface RunningRotator {
	/** `http://127.0.0.1:<port>`, with no credentials. Crawlee uses it as its only proxy. */
	readonly url: string;
	/** Credential-free description of the configuration, safe to log. */
	readonly summary: string;
	/** Stops the proxy and its store. Safe to call more than once. */
	close(): Promise<void>;
}

/**
 * Starts the rotator inside the Actor process, on loopback and an ephemeral port.
 *
 * The upstream pool comes from `env`: `ROTATOR_UPSTREAMS` (local tinyproxy pool) or, on the Apify platform,
 * `APIFY_PROXY_HOSTNAME`, `APIFY_PROXY_PORT` and `APIFY_PROXY_PASSWORD`. An empty pool is refused unless
 * `ROTATOR_ALLOW_DIRECT=true`, so a platform run without a proxy fails at start instead of crawling from the
 * Actor's own address.
 */
export async function startRotator(env: NodeJS.ProcessEnv): Promise<RunningRotator> {
	const config = loadConfig({
		...env,
		ROTATOR_PORT: '0',
		ROTATOR_ALLOW_DIRECT: env['ROTATOR_ALLOW_DIRECT'] ?? 'false',
		// A 429 or 503 goes to the crawler, which stops on a 429. The rotator's own retries would ask the Source again first.
		// An operator may raise it.
		ROTATOR_BACKOFF_MAX_ATTEMPTS: env['ROTATOR_BACKOFF_MAX_ATTEMPTS']?.trim() || '0',
	});
	if (config.upstreams.length === 0 && !config.allowDirectWhenEmpty) {
		throw new RangeError(
			'No upstream proxy configured: set ROTATOR_UPSTREAMS, run on Apify with a proxy, or set ROTATOR_ALLOW_DIRECT=true',
		);
	}

	const store: RateLimitStore = config.valkeyUrl
		? new ValkeyRateLimitStore({ url: config.valkeyUrl })
		: new InMemoryRateLimitStore();
	const proxy = createRotatorProxyServer({
		host: config.host,
		port: config.port,
		upstreams: config.upstreams,
		allowDirectWhenEmpty: config.allowDirectWhenEmpty,
		allowPrivateTargets: config.allowPrivateTargets,
		defaultRate: config.defaultRate,
		hostRates: config.hostRates,
		rateLimitMode: config.rateLimitMode,
		maxWaitMs: config.maxWaitMs,
		rateLimitStore: store,
		breaker: { failureThreshold: config.breakerFailureThreshold, cooldownMs: config.breakerCooldownMs },
		backoff: config.backoff,
		requestTimeoutMs: config.requestTimeoutMs,
		logger: createStderrLogger(),
	});

	let closing: Promise<void> | undefined;
	try {
		await proxy.listen();
	} catch (error) {
		await store.close();
		throw error;
	}
	return {
		url: proxy.url,
		summary: formatSafeConfigSummary(config),
		close() {
			closing ??= proxy.close().then(() => store.close());
			return closing;
		},
	};
}
