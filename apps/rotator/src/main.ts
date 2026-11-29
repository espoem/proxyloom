import { startNodeSdk } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { formatSafeConfigSummary, loadConfig } from './config.js';
import { formatSafeError } from './logger.js';
import { createRotatorProxyServer } from './proxy-server.js';
import { InMemoryRateLimitStore } from './rate-limit/memory-store.js';
import type { RateLimitStore } from './rate-limit/store.js';
import { ValkeyRateLimitStore } from './rate-limit/valkey-store.js';

async function main(): Promise<void> {
	const sdk = startNodeSdk({
		resourceAttributes: {
			[ATTR_SERVICE_NAME]: 'proxyloom-rotator',
		},
	});

	const config = loadConfig(process.env);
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
		breaker: {
			failureThreshold: config.breakerFailureThreshold,
			cooldownMs: config.breakerCooldownMs,
		},
		backoff: config.backoff,
		requestTimeoutMs: config.requestTimeoutMs,
	});

	let shuttingDown = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (shuttingDown) {
			return;
		}
		shuttingDown = true;
		process.stderr.write(`rotator shutting down on ${signal}\n`);
		try {
			await proxy.close();
			await store.close();
			await sdk.shutdown();
		} finally {
			process.exitCode = 0;
		}
	};

	process.once('SIGINT', () => {
		void shutdown('SIGINT');
	});
	process.once('SIGTERM', () => {
		void shutdown('SIGTERM');
	});

	const addr = await proxy.listen();
	process.stdout.write(`rotator listening on http://${addr.address}:${addr.port} ${formatSafeConfigSummary(config)}\n`);
}

main().catch((error: unknown) => {
	process.stderr.write(`rotator failed to start: ${formatSafeError(error)}\n`);
	process.exitCode = 1;
});
