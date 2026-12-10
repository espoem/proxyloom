import { log } from '@crawlee/cheerio';
import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { formatSafeError, parseHostRates } from '@proxyloom/rotator';
import { Actor } from 'apify';
import { randomUUID } from 'node:crypto';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { EMA_SOURCE } from './ema.js';
import { announceCrawlFinished, IngestSink } from './ingest-sink.js';
import { parseIngestTarget } from './ingest.js';
import { hostKeyOf, parseActorInput } from './input.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { evaluateOutcome } from './outcome.js';
import { createMedicineValidator, createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';
import { startActorTelemetry } from './telemetry.js';

const USER_AGENT = 'proxyloom-actor/0.0 (+https://github.com/espoem/proxyloom)';

const NOTHING_CRAWLED: CrawlSummary = {
	recordsPushed: 0,
	recordsInvalid: 0,
	requestsSucceeded: 0,
	requestsFailed: 0,
	skippedByRobots: [],
	emptyListPages: 0,
	driftedDetailPages: 0,
	rateLimited: false,
};

/** The per-Source summaries of one run. `ema` is absent when the input gave no `emaStartUrl`. */
interface RunSummary {
	readonly nrpzs: CrawlSummary;
	readonly ema?: CrawlSummary;
	/** Records the ingest API accepted. Absent when the run has no ingest target. */
	readonly ingested?: number;
	/** The lowercase UUID that names the accuracy evaluation of this run (`accuracy/<crawlId>.json`). Absent with no ingest target. */
	readonly crawlId?: string;
	/** Whether the ingest API took the end-of-crawl notice that starts the accuracy evaluation. Absent when it was not sent. */
	readonly crawlFinished?: boolean;
}

/** Records go to the default dataset and, when the run forwards to ingest, to the ingest buffer too. */
function sinkFor(ingest: IngestSink | undefined): { push(record: object): Promise<void> } {
	return {
		async push(record) {
			await Actor.pushData(record);
			await ingest?.push(record);
		},
	};
}

/**
 * The emission interval of the host's entry in the rate list, in seconds: `1/s` is 1, `10/m` is 6. The input check
 * guarantees an entry for every crawled host, so a missing one is a defect and the run stops rather than crawl unpaced.
 */
function intervalSecsFor(hostRates: string, url: string): number {
	const host = hostKeyOf(url);
	const policy = host === undefined ? undefined : parseHostRates(hostRates).get(host);
	if (policy === undefined) {
		throw new Error(`hostRates has no entry for the host of ${new URL(url).origin}: the crawl would run unpaced`);
	}
	return policy.periodMs / policy.rate / 1000;
}

async function crawl(signal: AbortSignal, crawledAt: Date): Promise<RunSummary> {
	// A UUID is lowercase letters, digits and dashes: the shape the accuracy evaluation accepts as a run id.
	const crawlId = randomUUID();
	const input = parseActorInput(await Actor.getInput());
	// The input (a platform run) wins over INGEST_URL and INGEST_TOKEN (the chart's Job); neither means no forwarding.
	const envTarget = parseIngestTarget(process.env);
	const target =
		input.ingest ?? (envTarget ? { baseUrl: envTarget.url.replace(/\/$/, ''), token: envTarget.token } : undefined);
	const ingestSink = (path: '/ingest' | '/ingest/medicines') =>
		target === undefined ? undefined : new IngestSink({ ...target, path, crawledAt });
	const providerIngest = ingestSink('/ingest');
	const medicineIngest = ingestSink('/ingest/medicines');
	const delivered = () => (providerIngest?.recordsSent ?? 0) + (medicineIngest?.recordsSent ?? 0);
	// After the last flush: tell ingest, which emits `crawl.finished.v1` and starts the accuracy evaluation (ADR 0013).
	// A run the signal cut short sends nothing: it must exit inside its grace period. A failed notice never fails the run.
	const finish = async (summary: RunSummary): Promise<RunSummary> => {
		if (target === undefined) return summary;
		const ingested = delivered();
		log.info(`Crawl id ${crawlId}`);
		if (signal.aborted) return { ...summary, ingested, crawlId };
		try {
			await announceCrawlFinished(target, {
				crawlId,
				crawledAt,
				finishedAt: new Date(),
				providersSent: providerIngest?.recordsSent ?? 0,
				medicinesSent: medicineIngest?.recordsSent ?? 0,
			});
			return { ...summary, ingested, crawlId, crawlFinished: true };
		} catch (error) {
			log.warning(`The ingest API was not told the crawl finished: ${formatSafeError(error)}`);
			return { ...summary, ingested, crawlId, crawlFinished: false };
		}
	};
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
			maxRequests: input.maxRequests,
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
			minRequestIntervalSecs: intervalSecsFor(input.hostRates, input.startUrl),
			validate: createRecordValidator(),
			sink: sinkFor(providerIngest),
		});
		// A stopped run still delivers what it had validated: SIGTERM drains instead of dropping the buffer.
		await providerIngest?.flush();
		if ((input.emaStartUrl === undefined && input.emaEparUrls === undefined) || signal.aborted) {
			return await finish({ nrpzs });
		}
		// One Source that says to slow down ends the run: the run has failed, and the others are not asked meanwhile.
		if (nrpzs.rateLimited) {
			log.warning('NRPZS answered 429 Too Many Requests, so EMA is not crawled in this run');
			return await finish({ nrpzs });
		}
		const emaUrl = input.emaStartUrl ?? input.emaEparUrls?.[0] ?? '';
		const ema = await crawlSource(EMA_SOURCE, {
			...common,
			...(input.emaStartUrl === undefined ? {} : { startUrl: input.emaStartUrl }),
			...(input.emaEparUrls === undefined ? {} : { detailUrls: input.emaEparUrls }),
			minRequestIntervalSecs: intervalSecsFor(input.hostRates, emaUrl),
			validate: createMedicineValidator(),
			sink: sinkFor(medicineIngest),
		});
		await medicineIngest?.flush();
		return await finish({ nrpzs, ema });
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
	const telemetry = startActorTelemetry();
	// The root span of the whole crawl. Its trace id is what ingest, the normalizer and teleward's Directory consumer
	// continue, and what OUTPUT reports as `traceId`.
	const root = telemetry.tracer.startSpan('crawl run');
	const reportedTraceId = telemetry.enabled ? { traceId: root.spanContext().traceId } : {};
	// The Job's storage disappears with its pod, so the log is where a person finds the trace to search for.
	if (telemetry.enabled) log.info('Trace started', { traceId: root.spanContext().traceId });
	let exit: { exitCode: number; statusMessage: string };
	try {
		const { nrpzs, ema, ingested, crawlId, crawlFinished } = await context.with(
			trace.setSpan(context.active(), root),
			() => crawl(signal, new Date()),
		);
		await Actor.setValue('OUTPUT', {
			...(ema === undefined ? nrpzs : { ...nrpzs, ema }),
			...(ingested === undefined ? {} : { ingest: { crawlId, recordsDelivered: ingested, crawlFinished } }),
			...reportedTraceId,
		});
		const outcomes = [evaluateOutcome(nrpzs, signal.aborted), ...(ema ? [evaluateOutcome(ema, signal.aborted)] : [])];
		const statusMessage = outcomes
			.map((outcome, index) => (ema ? `${index === 0 ? 'NRPZS' : 'EMA'}: ` : '') + outcome.statusMessage)
			.join(' | ');
		const failed = outcomes.some((outcome) => outcome.failed);
		log.info(statusMessage);
		exit = { exitCode: failed ? 1 : 0, statusMessage };
		endRoot(root, failed ? 'a Source crawl failed' : undefined);
	} catch (error) {
		// The message is scrubbed of credentials; the stack is not logged.
		log.error(`Actor failed: ${formatSafeError(error)}`);
		exit = { exitCode: 1, statusMessage: 'Failed: see the log' };
		endRoot(root, formatSafeError(error));
	}
	// Actor.exit() ends the process, so the spans are flushed first, on every path.
	await telemetry
		.shutdown()
		.catch((error: unknown) => log.warning(`Telemetry shutdown failed: ${formatSafeError(error)}`));
	await Actor.exit(exit);
}

function endRoot(root: Span, failure: string | undefined): void {
	if (failure !== undefined) {
		root.setStatus({ code: SpanStatusCode.ERROR, message: failure });
	}
	root.end();
}
