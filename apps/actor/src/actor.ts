import { log } from '@crawlee/cheerio';
import { formatSafeError } from '@proxyloom/rotator';
import { Actor } from 'apify';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { EMA_SOURCE } from './ema.js';
import { parseActorInput } from './input.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { evaluateOutcome } from './outcome.js';
import { createMedicineValidator, createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

const USER_AGENT = 'proxyloom-actor/0.0 (+https://github.com/espoem/proxyloom)';

const NOTHING_CRAWLED: CrawlSummary = {
	recordsPushed: 0,
	recordsInvalid: 0,
	requestsSucceeded: 0,
	requestsFailed: 0,
	skippedByRobots: [],
};

/** The per-Source summaries of one run. `ema` is absent when the input gave no `emaStartUrl`. */
interface RunSummary {
	readonly nrpzs: CrawlSummary;
	readonly ema?: CrawlSummary;
}

async function crawl(signal: AbortSignal): Promise<RunSummary> {
	const input = parseActorInput(await Actor.getInput());
	if (signal.aborted) {
		return { nrpzs: NOTHING_CRAWLED };
	}
	let rotator: RunningRotator | undefined;
	try {
		rotator = await startRotator({ ...process.env, ROTATOR_RATE: input.hostRates });
		log.info('Rotator started', { config: rotator.summary });
		if (signal.aborted) {
			return { nrpzs: NOTHING_CRAWLED };
		}
		const common = {
			proxyUrl: rotator.url,
			maxRecords: input.maxRecords,
			sink: { push: (record: object) => Actor.pushData(record) },
			logger: {
				info: (message: string, data?: Record<string, unknown>) => log.info(message, data),
				warning: (message: string, data?: Record<string, unknown>) => log.warning(message, data),
			},
			userAgent: USER_AGENT,
			signal,
		};
		const nrpzs = await crawlSource(NRPZS_SOURCE, {
			...common,
			startUrl: input.startUrl,
			validate: createRecordValidator(),
		});
		if (input.emaStartUrl === undefined || signal.aborted) {
			return { nrpzs };
		}
		const ema = await crawlSource(EMA_SOURCE, {
			...common,
			startUrl: input.emaStartUrl,
			validate: createMedicineValidator(),
		});
		return { nrpzs, ema };
	} finally {
		await rotator?.close();
	}
}

/**
 * Runs the Actor to its exit: 0 for a finished or drained run, 1 for a failed start, invalid input or a crawl that
 * failed (see `evaluateOutcome`). A run with an EMA crawl fails when either Source's crawl failed. `signal` aborts when
 * the process gets SIGTERM or SIGINT.
 *
 * OUTPUT is the NRPZS summary, plus the EMA summary under `ema` when EMA was crawled. Records of both Sources go to
 * the default dataset: an NRPZS record has `ico`, an EMA record has `product_number`.
 */
export async function runActor(signal: AbortSignal): Promise<void> {
	await Actor.init();
	try {
		const { nrpzs, ema } = await crawl(signal);
		await Actor.setValue('OUTPUT', ema === undefined ? nrpzs : { ...nrpzs, ema });
		const outcomes = [evaluateOutcome(nrpzs, signal.aborted), ...(ema ? [evaluateOutcome(ema, signal.aborted)] : [])];
		const statusMessage = outcomes
			.map((outcome, index) => (ema ? `${index === 0 ? 'NRPZS' : 'EMA'}: ` : '') + outcome.statusMessage)
			.join(' | ');
		const failed = outcomes.some((outcome) => outcome.failed);
		log.info(statusMessage);
		await Actor.exit({ exitCode: failed ? 1 : 0, statusMessage });
	} catch (error) {
		// The message is scrubbed of credentials; the stack is not logged.
		log.error(`Actor failed: ${formatSafeError(error)}`);
		await Actor.exit({ exitCode: 1, statusMessage: 'Failed: see the log' });
	}
}
