import { parseHostRates } from '@proxyloom/rotator';
import * as z from 'zod/mini';

/** Used when the run supplies no `hostRates`: one request per second to NRPZS, the polite default for a registry. */
export const DEFAULT_HOST_RATES = 'nrpzs.uzis.cz=1/s';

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

const inputSchema = z.object({
	startUrl: httpUrlSchema,
	maxRecords: z.optional(z.int().check(z.gte(1), z.lte(100_000))),
	hostRates: z.optional(hostRatesSchema),
});

export interface ActorInput {
	readonly startUrl: string;
	readonly maxRecords: number;
	readonly hostRates: string;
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
	const { startUrl, maxRecords, hostRates } = result.data;
	return { startUrl, maxRecords: maxRecords ?? DEFAULT_MAX_RECORDS, hostRates: hostRates ?? DEFAULT_HOST_RATES };
}
