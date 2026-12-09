import { normalizeHost, parseHostRates } from '@proxyloom/rotator';
import * as z from 'zod/mini';
import { DISTRICT_BY_CODE } from './nrpzs-districts.js';

/**
 * Used when the run supplies no `hostRates`. Each Source has a limit of its own: one request per second to NRPZS,
 * and one every six seconds to EMA, whose EPAR list is small and which is crawled politely by default.
 */
export const DEFAULT_HOST_RATES = 'nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1';

// zod's URL schema trims surrounding whitespace and accepts C0, DEL and C1 controls, so the raw text is checked
// first: the value the run reports is the value it was given.
const httpUrlSchema = z.pipe(
	z.string().check(
		z.refine((url) => !/[\s\p{Cc}]/u.test(url), {
			error: 'must not contain whitespace or control characters',
		}),
	),
	z.url({ protocol: /^https?$/, error: 'must be an http: or https: URL' }),
);

const DEFAULT_MAX_RECORDS = 1_000;
/** A run that names no `maxRequests` still sends at most this many page requests per Source, retries included. */
export const DEFAULT_MAX_REQUESTS = 50;
/** The register whose search lists the Actor crawls per district. */
const NRPZS_HOST = 'nrpzs.uzis.cz';

/**
 * The base URL of the ingest API: no credentials, query or fragment, and no path beyond a trailing slash, so the sink
 * alone chooses the route (`/ingest`, `/ingest/medicines`). The token never travels in the URL.
 */
const ingestUrlSchema = z.pipe(
	httpUrlSchema,
	z.string().check(
		z.refine(
			(value) => {
				const url = new URL(value);
				return (
					url.username === '' && url.password === '' && url.search === '' && url.hash === '' && url.pathname === '/'
				);
			},
			{ error: 'must be the base URL of the ingest API: no credentials, path, query or fragment' },
		),
		// The bearer token travels in a header: over http it would be readable on the way. Only the local machine may do that.
		z.refine(
			(value) => {
				const url = new URL(value);
				return url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
			},
			{ error: 'must be an https: URL (http: only for localhost)' },
		),
	),
);

/** A bearer token: printable ASCII with no whitespace, so it cannot split a header. */
const ingestTokenSchema = z
	.string()
	.check(z.regex(/^[\x21-\x7e]{16,512}$/, 'must be 16 to 512 visible ASCII characters'));

/** The rotator's own parser decides what a valid rate list is, so there is one grammar. Its message never echoes the text. */
function isValidHostRates(value: string): boolean {
	try {
		parseHostRates(value);
		return true;
	} catch {
		return false;
	}
}

/** The least time between two requests to a host that a rate list may ask for, unless the operator allows more. */
const MIN_INTERVAL_SECS = 1;

/** Whether every entry of the rate list keeps at least `MIN_INTERVAL_SECS` between two requests. */
function isSlowEnough(value: string): boolean {
	return [...parseHostRates(value).values()].every(
		(policy) => policy.periodMs / policy.rate / 1000 >= MIN_INTERVAL_SECS,
	);
}

const hostRatesSchema = z.string().check(
	z.maxLength(500),
	z.refine(isValidHostRates, {
		error: 'must be a comma-separated list of host=rate/unit[:burst=N], for example nrpzs.uzis.cz=1/s',
	}),
);

/** Whether the rate list has an entry for the host of `url`, so a Source is never crawled under the rotator's default rate. */
function hasRateFor(hostRates: string, url: string): boolean {
	// An unparseable URL or rate list is reported by its own field's check, so this one has nothing to add.
	const host = hostKeyOf(url);
	return host === undefined || !isValidHostRates(hostRates) || parseHostRates(hostRates).has(host);
}

/** The rate-list key of a URL's host, or undefined when the URL does not parse (its own field reports that). */
export function hostKeyOf(url: string): string | undefined {
	return URL.canParse(url) ? normalizeHost(new URL(url).hostname) : undefined;
}

/**
 * Whether `url` is on the NRPZS host and lacks a known `okres` code. The detail pages print no region or district, so a
 * list that is not filtered to one yields no valid record. Another host (the fixture site) is not judged here.
 */
function isNrpzsUrlWithoutDistrict(url: string): boolean {
	return hostKeyOf(url) === NRPZS_HOST && !DISTRICT_BY_CODE.has(new URL(url).searchParams.get('okres') ?? '');
}

/**
 * A host belongs to one Source: its extractor reads that host's pages and its limit is that host's. Two Sources on one
 * host would run the second Source's extractor over the first Source's pages and share one limit.
 */
function sourcesUseDifferentHosts(startUrl: string, emaStartUrl: string): boolean {
	const nrpzsHost = hostKeyOf(startUrl);
	return nrpzsHost === undefined || nrpzsHost !== hostKeyOf(emaStartUrl);
}

const inputSchema = z
	.object({
		startUrl: httpUrlSchema,
		emaStartUrl: z.optional(httpUrlSchema),
		emaEparUrls: z.optional(z.array(httpUrlSchema).check(z.minLength(1), z.maxLength(100))),
		maxRecords: z.optional(z.int().check(z.gte(1), z.lte(100_000))),
		maxRequests: z.optional(z.int().check(z.gte(1), z.lte(1_000_000))),
		hostRates: z.optional(hostRatesSchema),
		allowFastHostRates: z.optional(z.boolean()),
		ingestUrl: z.optional(ingestUrlSchema),
		ingestToken: z.optional(ingestTokenSchema),
	})
	.check(
		z.refine(
			({ hostRates, allowFastHostRates }) =>
				allowFastHostRates === true ||
				hostRates === undefined ||
				!isValidHostRates(hostRates) ||
				isSlowEnough(hostRates),
			{
				error: `must keep at least ${MIN_INTERVAL_SECS} s between two requests to a host (for example 1/s); set allowFastHostRates to ask for more`,
				path: ['hostRates'],
			},
		),
	)
	.check(
		z.refine(({ startUrl }) => !isNrpzsUrlWithoutDistrict(startUrl), {
			error: 'must be a per-district list of NRPZS: its okres parameter must be a district code (for example CZ0642)',
			path: ['startUrl'],
		}),
	)
	.check(
		z.refine(({ ingestUrl, ingestToken }) => (ingestUrl === undefined) === (ingestToken === undefined), {
			error: 'ingestUrl and ingestToken go together: set both or neither',
			path: ['ingestToken'],
		}),
	)
	.check(
		z.refine(
			({ startUrl, emaStartUrl, emaEparUrls, hostRates }) =>
				[startUrl, emaStartUrl, ...(emaEparUrls ?? [])].every(
					(url) => url === undefined || hasRateFor(hostRates ?? DEFAULT_HOST_RATES, url),
				),
			{
				error:
					'must list a rate for the host of startUrl, emaStartUrl and emaEparUrls, so every Source has its own limit',
				path: ['hostRates'],
			},
		),
	)
	.check(
		z.refine(
			({ startUrl, emaStartUrl, emaEparUrls }) =>
				[emaStartUrl, ...(emaEparUrls ?? [])].every(
					(url) => url === undefined || sourcesUseDifferentHosts(startUrl, url),
				),
			{
				error: 'must be on another host than startUrl: each Source needs a host of its own',
				path: ['emaStartUrl'],
			},
		),
	)
	.check(
		z.refine(
			({ emaStartUrl, emaEparUrls }) =>
				new Set([emaStartUrl, ...(emaEparUrls ?? [])].flatMap((url) => (url === undefined ? [] : [hostKeyOf(url)])))
					.size <= 1,
			{ error: 'must all be on one host: EMA is one Source with one limit', path: ['emaEparUrls'] },
		),
	);

export interface ActorInput {
	readonly startUrl: string;
	/** First EMA EPAR list page. Absent: the run crawls NRPZS only. */
	readonly emaStartUrl?: string;
	/** EPAR pages to read directly. The live EMA has no crawlable list, so a run names the EPARs it wants. */
	readonly emaEparUrls?: readonly string[];
	/** Applies to each Source on its own. */
	readonly maxRecords: number;
	/** Page requests sent per Source, retries included. Applies to each Source on its own. */
	readonly maxRequests: number;
	readonly hostRates: string;
	/** Where valid records are delivered, with the token that authorizes it. Both absent: the dataset only. */
	readonly ingest?: { readonly baseUrl: string; readonly token: string };
}

/**
 * Validates the Actor input. The message lists the failing fields and never the values.
 * `hostRates` is checked with the rotator's own parser, so a bad value is an input error before the rotator starts.
 */
export function parseActorInput(raw: unknown): ActorInput {
	const result = z.safeParse(inputSchema, raw);
	if (!result.success) {
		throw new RangeError(`Invalid Actor input: ${z.prettifyError(result.error)}`);
	}
	const { startUrl, emaStartUrl, emaEparUrls, maxRecords, maxRequests, hostRates, ingestUrl, ingestToken } =
		result.data;
	return {
		startUrl,
		...(emaStartUrl === undefined ? {} : { emaStartUrl }),
		...(emaEparUrls === undefined ? {} : { emaEparUrls }),
		maxRecords: maxRecords ?? DEFAULT_MAX_RECORDS,
		maxRequests: maxRequests ?? DEFAULT_MAX_REQUESTS,
		hostRates: hostRates ?? DEFAULT_HOST_RATES,
		...(ingestUrl === undefined || ingestToken === undefined
			? {}
			: { ingest: { baseUrl: new URL(ingestUrl).origin, token: ingestToken } }),
	};
}
