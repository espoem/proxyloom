import * as z from 'zod/mini';

/**
 * Parses an HTTP `Retry-After` header into a delay in milliseconds (RFC 9110, section 10.2.3).
 * The value is either delay-seconds (a non-negative integer) or an HTTP-date. RFC 9110 section
 * 5.6.7 requires recipients to accept all three HTTP-date forms: IMF-fixdate, the obsolete RFC 850
 * form, and the asctime form. Anything else (for example an ISO 8601 timestamp) returns undefined,
 * so the caller falls back to its own backoff. A date in the past means "retry now" and yields 0.
 */
const delaySecondsSchema = z.string().check(z.regex(/^\d+$/));
const httpDateSchema = z.union([
	z.string().check(z.regex(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/)),
	z
		.string()
		.check(
			z.regex(
				/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
			),
		),
	z.string().check(z.regex(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/)),
]);

export function parseRetryAfter(header: string | null | undefined, now: Date): number | undefined {
	const value = header?.trim();
	if (!value) return undefined;
	if (z.safeParse(delaySecondsSchema, value).success) return Number(value) * 1000;
	if (!z.safeParse(httpDateSchema, value).success) return undefined;
	// asctime carries no zone; RFC 9110 defines every HTTP-date as UTC.
	const at = Date.parse(value.endsWith('GMT') ? value : `${value} GMT`);
	if (Number.isNaN(at)) return undefined;
	return Math.max(0, at - now.getTime());
}
