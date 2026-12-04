import { log } from '@crawlee/cheerio';
import { formatSafeError } from '@proxyloom/rotator';
import { Actor } from 'apify';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { EMA_SOURCE } from './ema.js';
import { IngestSink } from './ingest-sink.js';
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
	/** Records the ingest API accepted. Absent when the input named no ingest target. */
	readonly ingested?: number;
}

/** Valid records go to the dataset, and to the ingest API when the run has a target for it. */
const sinkFor = (ingest: IngestSink | undefined) => ({
	push: async (record: object) => {
		await Actor.pushData(record);
		await ingest?.push(record);
	},
});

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
		// One crawl time for the whole run: with the record position it is the ordering key the normalizer applies.
		const crawledAt = new Date();
		const ingestSink = (path: '/ingest' | '/ingest/medicines') =>
			input.ingest === undefined
				? undefined
				: new IngestSink({ baseUrl: input.ingest.baseUrl, path, token: input.ingest.token, crawledAt });
		const common = {
			proxyUrl: rotator.url,
			maxRecords: input.maxRecords,
			logger: {
				info: (message: string, data?: Record<string, unknown>) => log.info(message, data),
				warning: (message: string, data?: Record<string, unknown>) => log.warning(message, data),
			},
			userAgent: USER_AGENT,
			signal,
		};
		const nrpzsIngest = ingestSink('/ingest');
		const nrpzs = await crawlSource(NRPZS_SOURCE, {
			...common,
			sink: sinkFor(nrpzsIngest),
			startUrl: input.startUrl,
			validate: createRecordValidator(),
		});
		// A stopped run still delivers what it had validated: SIGTERM drains instead of dropping the buffer.
		await nrpzsIngest?.flush();
		const delivered = () => (nrpzsIngest?.recordsSent ?? 0) + (emaIngest?.recordsSent ?? 0);
		const emaIngest = ingestSink('/ingest/medicines');
		if (input.emaStartUrl === undefined || signal.aborted) {
			return { nrpzs, ...(input.ingest ? { ingested: delivered() } : {}) };
		}
		const ema = await crawlSource(EMA_SOURCE, {
			...common,
			sink: sinkFor(emaIngest),
			startUrl: input.emaStartUrl,
			validate: createMedicineValidator(),
		});
		await emaIngest?.flush();
		return { nrpzs, ema, ...(input.ingest ? { ingested: delivered() } : {}) };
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
		const { nrpzs, ema, ingested } = await crawl(signal);
		await Actor.setValue('OUTPUT', {
			...nrpzs,
			...(ema === undefined ? {} : { ema }),
			...(ingested === undefined ? {} : { ingest: { recordsDelivered: ingested } }),
		});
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
