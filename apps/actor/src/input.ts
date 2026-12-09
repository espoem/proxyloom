import { normalizeHost, parseHostRates } from '@proxyloom/rotator';
import * as z from 'zod/mini';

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

const hostRatesSchema = z.string().check(
	z.maxLength(500),
	z.refine(isValidHostRates, {
		error: 'must be a comma-separated list of host=rate/unit[:burst=N], for example nrpzs.uzis.cz=1/s',
	}),
);

/** Whether the rate list has an entry for the host of `url`, so a Source is never crawled under the rotator's default rate. */
function hasRateFor(hostRates: string, url: string): boolean {
	// An unparseable URL or rate list is reported by its own field's check, so this one has nothing to add.
	if (!URL.canParse(url) || !isValidHostRates(hostRates)) {
		return true;
	}
	return parseHostRates(hostRates).has(normalizeHost(new URL(url).hostname));
}

/** The rate-list key of a URL's host, or undefined when the URL does not parse (its own field reports that). */
function hostKeyOf(url: string): string | undefined {
	return URL.canParse(url) ? normalizeHost(new URL(url).hostname) : undefined;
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
		maxRecords: z.optional(z.int().check(z.gte(1), z.lte(100_000))),
		hostRates: z.optional(hostRatesSchema),
		ingestUrl: z.optional(ingestUrlSchema),
		ingestToken: z.optional(ingestTokenSchema),
	})
	.check(
		z.refine(({ ingestUrl, ingestToken }) => (ingestUrl === undefined) === (ingestToken === undefined), {
			error: 'ingestUrl and ingestToken go together: set both or neither',
			path: ['ingestToken'],
		}),
	)
	.check(
		z.refine(
			({ emaStartUrl, hostRates }) =>
				emaStartUrl === undefined || hasRateFor(hostRates ?? DEFAULT_HOST_RATES, emaStartUrl),
			{ error: 'must list a rate for the host of emaStartUrl, so EMA has its own limit', path: ['hostRates'] },
		),
	)
	.check(
		z.refine(
			({ startUrl, emaStartUrl }) => emaStartUrl === undefined || sourcesUseDifferentHosts(startUrl, emaStartUrl),
			{ error: 'must be on another host than startUrl: each Source needs a host of its own', path: ['emaStartUrl'] },
		),
	);

export interface ActorInput {
	readonly startUrl: string;
	/** First EMA EPAR list page. Absent: the run crawls NRPZS only. */
	readonly emaStartUrl?: string;
	/** Applies to each Source on its own. */
	readonly maxRecords: number;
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
	const { startUrl, emaStartUrl, maxRecords, hostRates, ingestUrl, ingestToken } = result.data;
	return {
		startUrl,
		...(emaStartUrl === undefined ? {} : { emaStartUrl }),
		maxRecords: maxRecords ?? DEFAULT_MAX_RECORDS,
		hostRates: hostRates ?? DEFAULT_HOST_RATES,
		...(ingestUrl === undefined || ingestToken === undefined
			? {}
			: { ingest: { baseUrl: new URL(ingestUrl).origin, token: ingestToken } }),
	};
}
