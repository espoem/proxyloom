import * as z from 'zod/mini';

/** The longest a deployment may live (docs/adr/0009): the ADR caps the cost of a forgotten demo at four hours. */
export const MAX_TTL_HOURS = 4;

/** `ttl_hours` as the workflow passes it: a canonical whole number, no sign, no leading zero, 1 to MAX_TTL_HOURS. */
export const TtlHours = z.pipe(
	z.string().check(z.regex(/^[1-9][0-9]?$/)),
	z.pipe(
		z.transform((value: string) => Number(value)),
		z.number().check(z.int(), z.minimum(1), z.maximum(MAX_TTL_HOURS)),
	),
);

/** Hours added to the clock while the deploy is still running; the last pass leaves it out (0), so the ttl counts from the end. */
const GraceHours = z.pipe(
	z.string().check(z.regex(/^[0-3]$/)),
	z.transform((value: string) => Number(value)),
);

/**
 * The value of the `expires-at` tag: a UTC instant in seconds precision (`2026-12-04T15:00:00Z`). The first two passes
 * of a deploy add `graceHours` so the teardown cannot expire a stack under the deploy; the last pass adds none, which
 * starts the clock when the deployment is complete (docs/adr/0009).
 */
export function expiresAt(now: Date, ttlHours: string, graceHours = '0'): string {
	const hours = z.parse(TtlHours, ttlHours) + z.parse(GraceHours, graceHours);
	return new Date(now.getTime() + hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The tag `teardown` reads. Any other format is ignored by it, so this one value is the whole contract. */
export const EXPIRES_AT_TAG = 'expires-at';
