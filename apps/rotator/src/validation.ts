import * as z from 'zod/mini';

/**
 * Parses `value` with `schema` or throws a `RangeError` whose message is `label` plus the schema's own issue
 * messages. Issue messages never echo the input, so a secret in `value` cannot reach the error text.
 */
export function parseOrThrow<T extends z.ZodMiniType>(schema: T, value: unknown, label: string): z.output<T> {
	const result = z.safeParse(schema, value);
	if (!result.success) {
		throw new RangeError(`${label}: ${z.prettifyError(result.error)}`);
	}
	return result.data;
}

/** Integer of at least `min`, and at most `max` when given. */
export function boundedInt(min: number, max?: number): z.ZodMiniInt {
	const atLeast = z.gte(min, { error: `must be at least ${min}` });
	const bounded =
		max === undefined
			? z.int().check(atLeast)
			: z.int().check(atLeast, z.lte(max, { error: `must be at most ${max}` }));
	return bounded as z.ZodMiniInt;
}

/**
 * Refinement refusing whitespace and control characters (C0, DEL, C1). The one definition for the rotator, the Actor
 * input and the ingest credentials: zod's URL and string checks trim or accept them, so the raw text is checked first.
 */
export const noWhitespaceOrControl = (message: string): z.core.$ZodCheck<string> =>
	z.refine((value: string) => !/[\s\p{Cc}]/u.test(value), { error: message });

/** Network port, 1 to 65535. */
export const portSchema = boundedInt(1, 65_535);

/** Strictly positive finite number (zod numbers already reject NaN and Infinity). */
export const positiveNumberSchema = z.number().check(z.positive({ error: 'must be a positive finite number' }));

/** True for a usable pause duration; anything else (zero, negative, NaN) means "nothing to pause". */
export function isPositiveDuration(value: number): boolean {
	return z.safeParse(positiveNumberSchema, value).success;
}
