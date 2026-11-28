/**
 * Parses an HTTP `Retry-After` header into a delay in milliseconds (RFC 9110, section 10.2.3).
 * The value is either delay-seconds (a non-negative integer) or an HTTP-date. Returns undefined
 * for a missing or malformed header, so the caller falls back to its own backoff. A date in the
 * past means "retry now" and yields 0.
 */
export function parseRetryAfter(header: string | null | undefined, now: Date): number | undefined {
	const value = header?.trim();
	if (!value) return undefined;
	if (/^\d+$/.test(value)) return Number(value) * 1000;
	if (!/[a-z]/i.test(value)) return undefined;
	const at = Date.parse(value);
	if (Number.isNaN(at)) return undefined;
	return Math.max(0, at - now.getTime());
}
