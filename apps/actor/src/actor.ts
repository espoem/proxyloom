import { noopChargeCallback as emaNoopCharge, scrapeEma } from '@espoem/ema-epar-scraper';
import { noopChargeCallback as nrpzsNoopCharge, scrapeNrpzs } from '@espoem/nrpzs-scraper';
import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { formatSafeError, parseHostRates } from '@proxyloom/rotator';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { announceCrawlFinished, IngestSink } from './ingest-sink.js';
import { parseIngestTarget } from './ingest.js';
import { hostKeyOf, parseActorInput } from './input.js';
import { evaluateOutcome, type CrawlSummary } from './outcome.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';
import { createRotatorTransport, type OriginRewrite } from './rotator-transport.js';
import { startActorTelemetry } from './telemetry.js';

const USER_AGENT = 'proxyloom-actor/0.0 (+https://github.com/espoem/proxyloom)';
const NRPZS_CANONICAL_ORIGIN = 'https://nrpzs.uzis.cz';
const EMA_CANONICAL_ORIGIN = 'https://www.ema.europa.eu';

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

interface RunSummary {
	readonly nrpzs: CrawlSummary;
	readonly ema?: CrawlSummary;
	readonly ingested?: number;
	readonly crawlId?: string;
	readonly crawlFinished?: boolean;
}

function logLine(level: 'INFO' | 'WARN' | 'ERROR', message: string, data?: Record<string, unknown>): void {
	const suffix = data ? ` ${JSON.stringify(data)}` : '';
	process.stderr.write(`[${level}] ${message}${suffix}\n`);
}

function intervalMsFor(hostRates: string, url: string): number {
	const host = hostKeyOf(url);
	const policy = host === undefined ? undefined : parseHostRates(hostRates).get(host);
	if (policy === undefined) {
		throw new Error(`hostRates has no entry for the host of ${new URL(url).origin}: the crawl would run unpaced`);
	}
	return Math.round(policy.periodMs / policy.rate);
}

function readRawInput(env: NodeJS.ProcessEnv): unknown {
	const inline = env['ACTOR_INPUT_JSON']?.trim();
	if (inline) {
		return JSON.parse(inline) as unknown;
	}
	const inputFile =
		env['ACTOR_INPUT_FILE']?.trim() ||
		(env['APIFY_LOCAL_STORAGE_DIR']
			? join(env['APIFY_LOCAL_STORAGE_DIR'], 'key_value_stores', 'default', 'INPUT.json')
			: undefined);
	if (!inputFile) {
		throw new RangeError('No input configured: set ACTOR_INPUT_FILE or ACTOR_INPUT_JSON');
	}
	return JSON.parse(readFileSync(inputFile, 'utf8')) as unknown;
}

function writeRunOutput(env: NodeJS.ProcessEnv, output: Record<string, unknown>): void {
	const outputFile =
		env['ACTOR_OUTPUT_FILE']?.trim() ||
		(env['APIFY_LOCAL_STORAGE_DIR']
			? join(env['APIFY_LOCAL_STORAGE_DIR'], 'key_value_stores', 'default', 'OUTPUT')
			: undefined);
	if (!outputFile) {
		return;
	}
	mkdirSync(dirname(outputFile), { recursive: true });
	writeFileSync(outputFile, `${JSON.stringify(output, null, 2)}\n`);
}

function toCanonicalTarget(
	rawUrl: string,
	canonicalOrigin: string,
): { readonly url: string; readonly originRewrite?: OriginRewrite } {
	const parsed = new URL(rawUrl);
	if (parsed.protocol === 'https:') {
		return { url: rawUrl };
	}
	return {
		url: `${canonicalOrigin}${parsed.pathname}${parsed.search}`,
		originRewrite: { fromOrigin: canonicalOrigin, toOrigin: parsed.origin },
	};
}

function toCrawlSummary(telemetry: {
	readonly requestsMade: number;
	readonly recordsExtracted: number;
	readonly recordsRejected: number;
	readonly warnings: readonly string[];
}): CrawlSummary {
	const httpFailures = telemetry.warnings.filter((warning) => warning.startsWith('HTTP ')).length;
	const rateLimited = telemetry.warnings.some((warning) => warning.startsWith('HTTP 429'));
	return {
		recordsPushed: telemetry.recordsExtracted,
		recordsInvalid: telemetry.recordsRejected,
		requestsSucceeded: Math.max(0, telemetry.requestsMade - httpFailures),
		requestsFailed: httpFailures,
		skippedByRobots: [],
		emptyListPages: 0,
		driftedDetailPages: 0,
		rateLimited,
	};
}

async function crawl(signal: AbortSignal, crawledAt: Date, env: NodeJS.ProcessEnv): Promise<RunSummary> {
	const crawlId = randomUUID();
	const input = parseActorInput(readRawInput(env));
	const envTarget = parseIngestTarget(env);
	const target =
		input.ingest ?? (envTarget ? { baseUrl: envTarget.url.replace(/\/$/, ''), token: envTarget.token } : undefined);
	const ingestSink = (path: '/ingest' | '/ingest/medicines') =>
		target === undefined ? undefined : new IngestSink({ ...target, path, crawledAt });
	const providerIngest = ingestSink('/ingest');
	const medicineIngest = ingestSink('/ingest/medicines');
	const delivered = () => (providerIngest?.recordsSent ?? 0) + (medicineIngest?.recordsSent ?? 0);

	const finish = async (summary: RunSummary): Promise<RunSummary> => {
		if (target === undefined) return summary;
		const ingested = delivered();
		logLine('INFO', `Crawl id ${crawlId}`);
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
			logLine('WARN', `The ingest API was not told the crawl finished: ${formatSafeError(error)}`);
			return { ...summary, ingested, crawlId, crawlFinished: false };
		}
	};

	if (signal.aborted) {
		return { nrpzs: NOTHING_CRAWLED };
	}

	let rotator: RunningRotator | undefined;
	try {
		rotator = await startRotator({ ...env, ROTATOR_RATE: input.hostRates });
		logLine('INFO', 'Rotator started', { config: rotator.summary });
		if (signal.aborted) {
			return { nrpzs: NOTHING_CRAWLED };
		}

		const nrpzsTarget = toCanonicalTarget(input.startUrl, NRPZS_CANONICAL_ORIGIN);
		const nrpzsResult = await scrapeNrpzs(
			{
				startUrl: nrpzsTarget.url,
				maxRecords: input.maxRecords,
				maxRequests: input.maxRequests,
				minDelayMs: intervalMsFor(input.hostRates, input.startUrl),
				extractContacts: true,
				enablePayPerEvent: false,
				retainRecords: false,
			},
			{
				transport: createRotatorTransport({
					proxyUrl: rotator.url,
					userAgent: USER_AGENT,
					...(nrpzsTarget.originRewrite ? { originRewrite: nrpzsTarget.originRewrite } : {}),
				}),
				charge: nrpzsNoopCharge,
				userAgent: USER_AGENT,
				signal,
				sink: async (record) => {
					await providerIngest?.push(record);
				},
			},
		);
		const nrpzs = toCrawlSummary(nrpzsResult.telemetry);
		await providerIngest?.flush();

		if ((input.emaStartUrl === undefined && input.emaEparUrls === undefined) || signal.aborted) {
			return await finish({ nrpzs });
		}
		if (nrpzs.rateLimited) {
			logLine('WARN', 'NRPZS answered 429 Too Many Requests, so EMA is not crawled in this run');
			return await finish({ nrpzs });
		}

		const emaFirstUrl = input.emaStartUrl ?? input.emaEparUrls?.[0] ?? '';
		const emaTarget = toCanonicalTarget(emaFirstUrl, EMA_CANONICAL_ORIGIN);
		const emaStart = input.emaStartUrl ? toCanonicalTarget(input.emaStartUrl, EMA_CANONICAL_ORIGIN).url : undefined;
		const emaEparUrls = input.emaEparUrls?.map((url) => toCanonicalTarget(url, EMA_CANONICAL_ORIGIN).url);
		const emaResult = await scrapeEma(
			{
				...(emaStart === undefined ? {} : { startUrl: emaStart }),
				...(emaEparUrls === undefined ? {} : { eparUrls: emaEparUrls }),
				maxRecords: input.maxRecords,
				maxRequests: input.maxRequests,
				minDelayMs: intervalMsFor(input.hostRates, emaFirstUrl),
				enablePayPerEvent: false,
				retainRecords: false,
			},
			{
				transport: createRotatorTransport({
					proxyUrl: rotator.url,
					userAgent: USER_AGENT,
					...(emaTarget.originRewrite ? { originRewrite: emaTarget.originRewrite } : {}),
				}),
				charge: emaNoopCharge,
				userAgent: USER_AGENT,
				signal,
				sink: async (record) => {
					await medicineIngest?.push(record);
				},
			},
		);
		const ema = toCrawlSummary(emaResult.telemetry);
		await medicineIngest?.flush();
		return await finish({ nrpzs, ema });
	} finally {
		await rotator?.close();
	}
}

/**
 * Runs the internal crawl runner to completion: sets `process.exitCode` to 0 for a finished or drained run,
 * or 1 for a failed start, invalid input, or failed crawl outcome.
 */
export async function runActor(signal: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<number> {
	const telemetry = startActorTelemetry(env);
	const root = telemetry.tracer.startSpan('crawl run');
	const reportedTraceId = telemetry.enabled ? { traceId: root.spanContext().traceId } : {};
	if (telemetry.enabled) {
		logLine('INFO', 'Trace started', { traceId: root.spanContext().traceId });
	}
	let exitCode = 1;
	try {
		const { nrpzs, ema, ingested, crawlId, crawlFinished } = await context.with(
			trace.setSpan(context.active(), root),
			() => crawl(signal, new Date(), env),
		);
		writeRunOutput(env, {
			...(ema === undefined ? nrpzs : { ...nrpzs, ema }),
			...(ingested === undefined ? {} : { ingest: { crawlId, recordsDelivered: ingested, crawlFinished } }),
			...reportedTraceId,
		});
		const outcomes = [evaluateOutcome(nrpzs, signal.aborted), ...(ema ? [evaluateOutcome(ema, signal.aborted)] : [])];
		const statusMessage = outcomes
			.map((outcome, index) => (ema ? `${index === 0 ? 'NRPZS' : 'EMA'}: ` : '') + outcome.statusMessage)
			.join(' | ');
		const failed = outcomes.some((outcome) => outcome.failed);
		logLine('INFO', statusMessage);
		exitCode = failed ? 1 : 0;
		endRoot(root, failed ? 'a Source crawl failed' : undefined);
	} catch (error) {
		logLine('ERROR', `Runner failed: ${formatSafeError(error)}`);
		exitCode = 1;
		endRoot(root, formatSafeError(error));
	}
	await telemetry
		.shutdown()
		.catch((error: unknown) => logLine('WARN', `Telemetry shutdown failed: ${formatSafeError(error)}`));
	process.exitCode = exitCode;
	return exitCode;
}

function endRoot(root: Span, failure: string | undefined): void {
	if (failure !== undefined) {
		root.setStatus({ code: SpanStatusCode.ERROR, message: failure });
	}
	root.end();
}
