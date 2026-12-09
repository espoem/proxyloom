import {
	CheerioCrawler,
	EnqueueStrategy,
	NonRetryableError,
	ProxyConfiguration,
	Session,
	SessionPool,
} from '@crawlee/cheerio';
import { ImpitHttpClient } from '@crawlee/impit-client';
import { formatSafeError } from '@proxyloom/rotator';
import { metrics } from '@opentelemetry/api';
import type { CheerioAPI } from 'cheerio';
import type { RecordValidation } from './record-validator.js';

/** The largest response body the crawler reads. A page of the registers is a few hundred kilobytes at most. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** The crawl reached `maxRequests`: nothing more is sent. Not retried, and not a failure of the page. */
class RequestCapReached extends NonRetryableError {}

/** What a list page says about the records it links, carried to each detail page (the district a search was filtered to). */
export type ListContext = Readonly<Record<string, string>>;

/** What the crawler needs to know about one Source: where its links are and how to read a detail page. */
export interface SourceAdapter {
	/** For logs only. */
	readonly name: string;
	/** The contract a record is validated against, named in the rejection log. */
	readonly contract: string;
	/** Links a list page enqueues as detail pages. */
	readonly detailLinkSelector: string;
	/** Links a list page enqueues as further list pages. */
	readonly listLinkSelector: string;
	/** Dot paths of the fields a page must yield (`address.postal_code`). A blank one means the layout drifted. */
	readonly requiredFields: readonly string[];
	/**
	 * Dot paths of fields the contract does not require but the extractor reads. A page may lack one for good reason (a
	 * provider with no website), so a blank one is warned about and never fails a page or a run.
	 */
	readonly optionalFields: readonly string[];
	/**
	 * What a list page says about every record it links and a detail page does not (the district a search was filtered
	 * to). It travels with each detail request. Absent: nothing is carried.
	 */
	listContext?($: CheerioAPI): ListContext | undefined;
	/** Reads a detail page into the shape of the contract, with no promise that it is valid. `context` is the list page's. */
	extract($: CheerioAPI, pageUrl: string, context: ListContext): unknown;
}

/** Where valid records go. In the Actor this is the default dataset. */
export interface RecordSink<T> {
	push(record: T): Promise<void>;
}

export interface CrawlLogger {
	info(message: string, data?: Record<string, unknown>): void;
	warning(message: string, data?: Record<string, unknown>): void;
}

export interface CrawlOptions<T> {
	/** First list page of the Source. Only its host is crawled. */
	readonly startUrl?: string;
	/** Detail pages to read directly, for a Source whose list cannot be crawled (the live EMA). */
	readonly detailUrls?: readonly string[];
	/** The rotator's loopback URL. Every request, `robots.txt` included, goes through it. */
	readonly proxyUrl: string;
	readonly maxRecords: number;
	/**
	 * The most page requests the crawler sends to the Source, list pages and every retry included, so a Source that
	 * fails is not asked more often than one that answers. `robots.txt` is not counted. Absent: no cap (the Actor
	 * always sets one).
	 */
	readonly maxRequests?: number;
	/**
	 * The least time between two requests to the Source, kept by the crawler itself. The rotator limits per connection
	 * it sees, and an HTTPS Source gets one tunnel for several requests, so the crawler paces them too.
	 */
	readonly minRequestIntervalSecs?: number;
	readonly validate: (candidate: unknown) => RecordValidation<T>;
	readonly sink: RecordSink<T>;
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
	/** List pages that linked no detail page at all: the layout drifted or the page is not a list. */
	readonly emptyListPages: number;
	/** Detail pages that lacked a required field: the layout drifted. */
	readonly driftedDetailPages: number;
	/** The Source answered 429 and the crawl stopped there. */
	readonly rateLimited: boolean;
}

/**
 * Counts pages whose layout no longer matches the extractor. The instrument is created at the time of use, because the
 * metrics API has no proxy: a meter taken before the SDK starts stays a no-op for good.
 */
function countLayoutDrift(source: string, page: 'list' | 'detail'): void {
	metrics
		.getMeter('proxyloom-actor')
		.createCounter('proxyloom.actor.layout_drift', {
			description:
				'Pages whose layout no longer matches the extractor: a list page with no detail links, or a detail page missing a required field.',
		})
		.add(1, { source, page });
}

/** The context a list page attached to a detail request: strings only, whatever else the queue stored. */
function asContext(userData: Readonly<Record<string, unknown>>): ListContext {
	return Object.fromEntries(
		Object.entries(userData).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
	);
}

function valueAt(candidate: unknown, path: string): unknown {
	let current: unknown = candidate;
	for (const key of path.split('.')) {
		current = typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined;
	}
	return current;
}

function isBlank(value: unknown): boolean {
	return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

/** The response with its body cut off by an error once it passes `limit` bytes, so a huge page is never read whole. */
function limitedResponse(response: Response, limit: number): Response {
	const body = response.body;
	if (body === null) {
		return response;
	}
	let seen = 0;
	const counted = body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				seen += chunk.byteLength;
				if (seen > limit) {
					controller.error(new NonRetryableError(`The response is larger than ${limit} bytes`));
					return;
				}
				controller.enqueue(chunk);
			},
		}),
	);
	const limited = new Response(counted, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
	Object.defineProperty(limited, 'url', { value: response.url });
	return limited;
}

const LABEL_LIST = 'LIST';
const LABEL_DETAIL = 'DETAIL';

/** Crawls one Source's list and detail pages, validates each record and pushes the valid ones. */
export async function crawlSource<T>(source: SourceAdapter, options: CrawlOptions<T>): Promise<CrawlSummary> {
	const { startUrl, detailUrls = [], proxyUrl, maxRecords, validate, sink, logger, userAgent } = options;
	let recordsPushed = 0;
	let recordsInvalid = 0;
	let requestsFailed = 0;
	let requestsSucceeded = 0;
	let emptyListPages = 0;
	let driftedDetailPages = 0;
	let rateLimited = false;
	let requestsSent = 0;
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
		// 429 reaches the request handler, which stops the crawl: Crawlee would otherwise retire the session and ask again.
		// The other blocked statuses (401, 403) keep their default handling.
		blockedStatusCodes: [401, 403],
		ignoreHttpErrorStatusCodes: [429],
		...(options.minRequestIntervalSecs === undefined ? {} : { sameDomainDelaySecs: options.minRequestIntervalSecs }),
		// Every attempt passes this hook, so the cap counts requests sent, retries included, not pages handled.
		preNavigationHooks: [
			async () => {
				if (options.maxRequests !== undefined && requestsSent >= options.maxRequests) {
					await crawler.stop();
					throw new RequestCapReached(`maxRequests (${options.maxRequests}) reached`);
				}
				requestsSent += 1;
			},
		],
		postNavigationHooks: [
			async ({ request, response }) => {
				// The crawler asked one host. Another host's page is not read, and its links are not followed.
				if (new URL(response.url).origin !== new URL(request.url).origin) {
					await response.body?.cancel().catch(() => {});
					throw new NonRetryableError('The Source redirected to another origin');
				}
				const declared = Number(response.headers.get('content-length'));
				if (declared > MAX_RESPONSE_BYTES) {
					await response.body?.cancel().catch(() => {});
					throw new NonRetryableError(`The response is larger than ${MAX_RESPONSE_BYTES} bytes`);
				}
				return { response: limitedResponse(response, MAX_RESPONSE_BYTES) };
			},
		],
		navigationTimeoutSecs: 60,
		requestHandlerTimeoutSecs: 60,
		onSkippedRequest: ({ request, reason }) => {
			if (reason === 'robotsTxt') {
				skippedByRobots.add(request.url);
			}
		},
		// A request counts as succeeded only once its handler finishes: a throw (a sink outage, say) sends it to a
		// retry and finally to failedRequestHandler, and must not count on both sides.
		async requestHandler({ request, response, $, enqueueLinks, log }) {
			if (response.status === 429) {
				// A Source that answers 429 is asked to slow down, not hammered: no retry, and the crawl stops.
				rateLimited = true;
				requestsFailed += 1;
				logger.warning('Source answered 429 Too Many Requests, stopping the crawl', {
					source: source.name,
					url: new URL(request.url).pathname,
				});
				await crawler.stop();
				return;
			}
			if (recordsPushed >= maxRecords) {
				requestsSucceeded += 1;
				await crawler.stop();
				return;
			}
			if (request.label === LABEL_DETAIL) {
				const candidate = source.extract($, request.url, asContext(request.userData));
				const missing = source.requiredFields.filter((path) => isBlank(valueAt(candidate, path)));
				if (missing.length > 0) {
					driftedDetailPages += 1;
					countLayoutDrift(source.name, 'detail');
					// Paths of the missing fields only: a value may be personal data.
					logger.warning('Layout drift', {
						source: source.name,
						page: 'detail',
						url: new URL(request.url).pathname,
						missingFields: missing,
					});
				}
				const missingOptional = source.optionalFields.filter((path) => isBlank(valueAt(candidate, path)));
				if (missingOptional.length > 0) {
					logger.warning('Layout drift in optional fields', {
						source: source.name,
						page: 'detail',
						url: new URL(request.url).pathname,
						missingFields: missingOptional,
					});
				}
				const result = validate(candidate);
				if (result.valid) {
					await sink.push(result.record);
					recordsPushed += 1;
				} else {
					recordsInvalid += 1;
					// Paths and rules only: a rejected value may be personal data or a secret.
					logger.warning(`Record rejected by ${source.contract}`, {
						url: new URL(request.url).pathname,
						issues: result.issues,
					});
				}
				requestsSucceeded += 1;
				return;
			}
			log.debug('List page');
			// Same origin, not the library default of the same host name: that default ignores scheme and port, so a
			// link to another port of the Source's host would be crawled.
			const sameOrigin = EnqueueStrategy.SameOrigin;
			if ($(source.detailLinkSelector).length === 0) {
				emptyListPages += 1;
				countLayoutDrift(source.name, 'list');
				logger.warning('Layout drift', {
					source: source.name,
					page: 'list',
					url: new URL(request.url).pathname,
					detailLinks: 0,
				});
				// A list that links nothing is a layout that no longer fits: its pager would only be walked in vain.
				requestsSucceeded += 1;
				await crawler.stop();
				return;
			}
			await enqueueLinks({
				selector: source.detailLinkSelector,
				label: LABEL_DETAIL,
				strategy: sameOrigin,
				userData: source.listContext?.($) ?? {},
			});
			await enqueueLinks({ selector: source.listLinkSelector, label: LABEL_LIST, strategy: sameOrigin });
			requestsSucceeded += 1;
		},
		failedRequestHandler({ request }, error) {
			if (error instanceof RequestCapReached) {
				return;
			}
			requestsFailed += 1;
			logger.warning('Request failed', { url: new URL(request.url).pathname, error: formatSafeError(error) });
		},
	});

	const stopOnAbort = (): void => {
		void crawler.stop();
	};
	options.signal?.addEventListener('abort', stopOnAbort, { once: true });
	try {
		await crawler.run([
			...(startUrl === undefined ? [] : [{ url: startUrl, label: LABEL_LIST }]),
			...detailUrls.map((url) => ({ url, label: LABEL_DETAIL })),
		]);
	} finally {
		options.signal?.removeEventListener('abort', stopOnAbort);
	}
	logger.info(`Crawl of ${source.name} finished`, {
		recordsPushed,
		recordsInvalid,
		requestsFailed,
		skippedByRobots: skippedByRobots.size,
		emptyListPages,
		driftedDetailPages,
		rateLimited,
	});
	return {
		recordsPushed,
		recordsInvalid,
		requestsSucceeded,
		requestsFailed,
		skippedByRobots: [...skippedByRobots],
		emptyListPages,
		driftedDetailPages,
		rateLimited,
	};
}
