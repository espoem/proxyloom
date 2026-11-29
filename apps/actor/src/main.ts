import { log } from '@crawlee/cheerio';
import { formatSafeError } from '@proxyloom/rotator';
import { Actor } from 'apify';
import { crawlNrpzs, type CrawlSummary } from './crawler.js';
import { DEFAULT_HOST_RATES, parseActorInput } from './input.js';
import { createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

const USER_AGENT = 'proxyloom-actor/0.0 (+https://github.com/espoem/proxyloom)';

async function run(): Promise<CrawlSummary> {
	const input = parseActorInput(await Actor.getInput());
	const abort = new AbortController();
	let rotator: RunningRotator | undefined;
	const onSignal = (): void => {
		abort.abort();
	};
	process.once('SIGTERM', onSignal);
	process.once('SIGINT', onSignal);

	try {
		rotator = await startRotator({ ...process.env, ROTATOR_RATE: input.hostRates || DEFAULT_HOST_RATES });
		log.info('Rotator started', { config: rotator.summary });
		const summary = await crawlNrpzs({
			startUrl: input.startUrl,
			proxyUrl: rotator.url,
			maxRecords: input.maxRecords,
			validate: createRecordValidator(),
			sink: { push: (record) => Actor.pushData(record) },
			logger: {
				info: (message, data) => log.info(message, data),
				warning: (message, data) => log.warning(message, data),
			},
			userAgent: USER_AGENT,
			signal: abort.signal,
		});
		await Actor.setValue('OUTPUT', summary);
		return summary;
	} finally {
		process.off('SIGTERM', onSignal);
		process.off('SIGINT', onSignal);
		await rotator?.close();
	}
}

await Actor.init();
try {
	await run();
	await Actor.exit();
} catch (error) {
	// The message is scrubbed of credentials; the stack is not logged.
	log.error(`Actor failed: ${formatSafeError(error)}`);
	await Actor.exit({ exitCode: 1 });
}
