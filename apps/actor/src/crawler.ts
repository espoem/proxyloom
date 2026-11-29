import { CheerioCrawler, ProxyConfiguration, Session, SessionPool } from '@crawlee/cheerio';
import { ImpitHttpClient } from '@crawlee/impit-client';
import type { ProviderRecord } from '@espoem/proxyloom-contracts';
import { formatSafeError } from '@proxyloom/rotator';
import { DETAIL_LINK_SELECTOR, extractProviderCandidate, LIST_LINK_SELECTOR } from './nrpzs.js';
import type { RecordValidation } from './record-validator.js';

/** Where valid records go. In the Actor this is the default dataset. */
export interface RecordSink {
	push(record: ProviderRecord): Promise<void>;
}

export interface CrawlLogger {
	info(message: string, data?: Record<string, unknown>): void;
	warning(message: string, data?: Record<string, unknown>): void;
}

export interface CrawlOptions {
	/** First list page of the Source. */
	readonly startUrl: string;
	/** The rotator's loopback URL. Every request, `robots.txt` included, goes through it. */
	readonly proxyUrl: string;
	readonly maxRecords: number;
	readonly validate: (candidate: unknown) => RecordValidation;
	readonly sink: RecordSink;
	readonly logger: CrawlLogger;
	/** Identifies the crawler to the Source. */
	readonly userAgent: string;
	readonly maxConcurrency?: number;
	/** Asks the crawler to stop early, for example on SIGTERM. */
	readonly signal?: AbortSignal;
}

export interface CrawlSummary {
	readonly recordsPushed: number;
	readonly recordsInvalid: number;
	/** Requests whose handler ran to the end (list pages and detail pages, valid or not). */
	readonly requestsSucceeded: number;
	/** URLs the crawler did not request because `robots.txt` disallows them. */
	readonly skippedByRobots: readonly string[];
	/** Requests that still failed after their retries. */
	readonly requestsFailed: number;
}

const LABEL_LIST = 'LIST';
const LABEL_DETAIL = 'DETAIL';

/** Crawls the NRPZS provider list and detail pages, validates each record and pushes the valid ones. */
export async function crawlNrpzs(options: CrawlOptions): Promise<CrawlSummary> {
	const { startUrl, proxyUrl, maxRecords, validate, sink, logger, userAgent } = options;
	let recordsPushed = 0;
	let recordsInvalid = 0;
	let requestsFailed = 0;
	let requestsSucceeded = 0;
	const skippedByRobots = new Set<string>();

	// The crawler takes either a proxy configuration or its own session pool. This pool is needed for the empty
	// fingerprint, which turns off browser impersonation so the honest user agent set on the HTTP client is what the Source sees.
	// Each session carries the rotator as its proxy, and robots.txt is fetched through the session too.
	const proxyConfiguration = new ProxyConfiguration({ proxyUrls: [proxyUrl] });
	const sessionPool = new SessionPool({
		sessionOptions: { fingerprint: {} },
		createSessionFunction: async (opts) =>
			new Session({
				...opts?.sessionOptions,
				proxyInfo: await proxyConfiguration.newProxyInfo(opts?.sessionOptions?.proxyInfo),
			}),
	});

	const crawler = new CheerioCrawler({
		sessionPool,
		httpClient: new ImpitHttpClient({ headers: { 'user-agent': userAgent } }),
		respectRobotsTxtFile: { userAgent },
		maxConcurrency: options.maxConcurrency ?? 4,
		maxRequestRetries: 2,
		navigationTimeoutSecs: 60,
		requestHandlerTimeoutSecs: 60,
		onSkippedRequest: ({ request, reason }) => {
			if (reason === 'robotsTxt') {
				skippedByRobots.add(request.url);
			}
		},
		// A request counts as succeeded only once its handler finishes: a throw (a sink outage, say) sends it to a
		// retry and finally to failedRequestHandler, and must not count on both sides.
		async requestHandler({ request, $, enqueueLinks, log }) {
			if (recordsPushed >= maxRecords) {
				requestsSucceeded += 1;
				await crawler.stop();
				return;
			}
			if (request.label === LABEL_DETAIL) {
				const result = validate(extractProviderCandidate($));
				if (result.valid) {
					await sink.push(result.record);
					recordsPushed += 1;
				} else {
					recordsInvalid += 1;
					// Paths and rules only: a rejected value may be personal data or a secret.
					logger.warning('Record rejected by provider.record.v1', {
						url: new URL(request.url).pathname,
						issues: result.issues,
					});
				}
				requestsSucceeded += 1;
				return;
			}
			log.debug('List page');
			await enqueueLinks({ selector: DETAIL_LINK_SELECTOR, label: LABEL_DETAIL });
			await enqueueLinks({ selector: LIST_LINK_SELECTOR, label: LABEL_LIST });
			requestsSucceeded += 1;
		},
		failedRequestHandler({ request }, error) {
			requestsFailed += 1;
			logger.warning('Request failed', { url: new URL(request.url).pathname, error: formatSafeError(error) });
		},
	});

	const stopOnAbort = (): void => {
		void crawler.stop();
	};
	options.signal?.addEventListener('abort', stopOnAbort, { once: true });
	try {
		await crawler.run([{ url: startUrl, label: LABEL_LIST }]);
	} finally {
		options.signal?.removeEventListener('abort', stopOnAbort);
	}
	logger.info('Crawl finished', {
		recordsPushed,
		recordsInvalid,
		requestsFailed,
		skippedByRobots: skippedByRobots.size,
	});
	return { recordsPushed, recordsInvalid, requestsSucceeded, requestsFailed, skippedByRobots: [...skippedByRobots] };
}
