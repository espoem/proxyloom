import * as z from 'zod/mini';

/** Used when the run supplies no `hostRates`: one request per second to NRPZS, the polite default for a registry. */
export const DEFAULT_HOST_RATES = 'nrpzs.uzis.cz=1/s';

const httpUrlSchema = z.url({ protocol: /^https?$/, error: 'must be an http: or https: URL' });

const DEFAULT_MAX_RECORDS = 1_000;

const inputSchema = z.object({
	startUrl: httpUrlSchema,
	maxRecords: z.optional(z.int().check(z.gte(1), z.lte(100_000))),
	hostRates: z.optional(z.string().check(z.maxLength(500))),
});

export interface ActorInput {
	readonly startUrl: string;
	readonly maxRecords: number;
	readonly hostRates: string;
}

/**
 * Validates the Actor input. The message lists the failing fields and never the values.
 * A rate string is checked by the rotator's own parser when the rotator starts.
 */
export function parseActorInput(raw: unknown): ActorInput {
	const result = z.safeParse(inputSchema, raw);
	if (!result.success) {
		throw new RangeError(`Invalid Actor input: ${z.prettifyError(result.error)}`);
	}
	const { startUrl, maxRecords, hostRates } = result.data;
	return { startUrl, maxRecords: maxRecords ?? DEFAULT_MAX_RECORDS, hostRates: hostRates ?? DEFAULT_HOST_RATES };
}
