import { log } from '@crawlee/cheerio';
import { formatSafeError } from '@proxyloom/rotator';
import { Actor } from 'apify';
import { crawlNrpzs, type CrawlSummary } from './crawler.js';
import { parseActorInput } from './input.js';
import { evaluateOutcome } from './outcome.js';
import { createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

const USER_AGENT = 'proxyloom-actor/0.0 (+https://github.com/espoem/proxyloom)';

const NOTHING_CRAWLED: CrawlSummary = {
	recordsPushed: 0,
	recordsInvalid: 0,
	requestsSucceeded: 0,
	requestsFailed: 0,
	skippedByRobots: [],
};

async function crawl(signal: AbortSignal): Promise<CrawlSummary> {
	const input = parseActorInput(await Actor.getInput());
	if (signal.aborted) {
		return NOTHING_CRAWLED;
	}
	let rotator: RunningRotator | undefined;
	try {
		rotator = await startRotator({ ...process.env, ROTATOR_RATE: input.hostRates });
		log.info('Rotator started', { config: rotator.summary });
		if (signal.aborted) {
			return NOTHING_CRAWLED;
		}
		return await crawlNrpzs({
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
			signal,
		});
	} finally {
		await rotator?.close();
	}
}

/**
 * Runs the Actor to its exit: 0 for a finished or drained run, 1 for a failed start, invalid input or a crawl that
 * failed (see `evaluateOutcome`). `signal` aborts when the process gets SIGTERM or SIGINT.
 */
export async function runActor(signal: AbortSignal): Promise<void> {
	await Actor.init();
	try {
		const summary = await crawl(signal);
		await Actor.setValue('OUTPUT', summary);
		const outcome = evaluateOutcome(summary, signal.aborted);
		log.info(outcome.statusMessage);
		await Actor.exit({ exitCode: outcome.failed ? 1 : 0, statusMessage: outcome.statusMessage });
	} catch (error) {
		// The message is scrubbed of credentials; the stack is not logged.
		log.error(`Actor failed: ${formatSafeError(error)}`);
		await Actor.exit({ exitCode: 1, statusMessage: 'Failed: see the log' });
	}
}
