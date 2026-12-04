import { log } from '@crawlee/cheerio';
import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { formatSafeError } from '@proxyloom/rotator';
import { Actor } from 'apify';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { EMA_SOURCE } from './ema.js';
import { createIngestSink, parseIngestTarget, type IngestSink } from './ingest.js';
import { parseActorInput } from './input.js';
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
};

/** The per-Source summaries of one run. `ema` is absent when the input gave no `emaStartUrl`. */
interface RunSummary {
	readonly nrpzs: CrawlSummary;
	readonly ema?: CrawlSummary;
}

/** Records go to the default dataset and, when the run forwards to ingest, to the ingest buffer too. */
function sinkFor(ingest: IngestSink<object> | undefined): { push(record: object): Promise<void> } {
	return {
		async push(record) {
			await Actor.pushData(record);
			await ingest?.push(record);
		},
	};
}

async function crawl(signal: AbortSignal, crawledAt: string): Promise<RunSummary> {
	const ingestTarget = parseIngestTarget(process.env);
	const providerIngest = ingestTarget
		? createIngestSink<object>({ target: ingestTarget, path: '/ingest', crawledAt })
		: undefined;
	const medicineIngest = ingestTarget
		? createIngestSink<object>({ target: ingestTarget, path: '/ingest/medicines', crawledAt })
		: undefined;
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
			sink: sinkFor(providerIngest),
		});
		await providerIngest?.flush();
		if (input.emaStartUrl === undefined || signal.aborted) {
			return { nrpzs };
		}
		const ema = await crawlSource(EMA_SOURCE, {
			...common,
			startUrl: input.emaStartUrl,
			validate: createMedicineValidator(),
			sink: sinkFor(medicineIngest),
		});
		await medicineIngest?.flush();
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
	const telemetry = startActorTelemetry();
	// The root span of the whole crawl. Its trace id is what ingest, the normalizer and teleward's Directory consumer
	// continue, and what OUTPUT reports as `traceId`.
	const root = telemetry.tracer.startSpan('crawl run');
	const reportedTraceId = telemetry.enabled ? { traceId: root.spanContext().traceId } : {};
	// The Job's storage disappears with its pod, so the log is where a person finds the trace to search for.
	if (telemetry.enabled) log.info('Trace started', { traceId: root.spanContext().traceId });
	let exit: { exitCode: number; statusMessage: string };
	try {
		const { nrpzs, ema } = await context.with(trace.setSpan(context.active(), root), () =>
			crawl(signal, new Date().toISOString()),
		);
		await Actor.setValue('OUTPUT', { ...(ema === undefined ? nrpzs : { ...nrpzs, ema }), ...reportedTraceId });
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
