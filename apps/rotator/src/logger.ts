/**
 * Redacts credentials (`user:pass@`) from URLs and arbitrary error/log strings so secrets never
 * reach logs, stderr, metrics, or thrown error messages — even when a URL is malformed.
 */
// Everything between `://` and the last `@` of the whitespace-free token is treated as userinfo, so
// passwords containing `/ ? # @ : + =` or percent-escapes cannot leak. Over-redaction is the safe failure.
// The scan is linear per token (no backtracking regex), so hostile log input cannot cause ReDoS.
const SCHEME_CHAR = /^[a-zA-Z0-9+.-]$/;
const LETTER = /^[a-zA-Z]$/;
// Anchored at a segment start, with disjoint classes around the single `:`, so it cannot backtrack.
const BARE_USERINFO_AT_START = /^[^/\s"'@:]+:[^/\s"'@]+@/;

function redactSchemeUserinfo(token: string): string {
	const separator = token.indexOf('://');
	if (separator <= 0) return token;
	let start = separator;
	while (start > 0 && SCHEME_CHAR.test(token[start - 1]!)) start -= 1;
	while (start < separator && !LETTER.test(token[start]!)) start += 1;
	const at = token.lastIndexOf('@');
	if (start === separator || at < separator + 3) return token;
	return `${token.slice(0, separator + 3)}[REDACTED]${token.slice(at)}`;
}

function redactBareUserinfo(segment: string): string {
	const match = BARE_USERINFO_AT_START.exec(segment);
	return match ? `[REDACTED]@${segment.slice(match[0].length)}` : segment;
}

export function redactCredentialsInText(text: string): string {
	return text
		.split(/(\s+)/)
		.map((token) =>
			redactSchemeUserinfo(token)
				.split(/(["'])/)
				.map(redactBareUserinfo)
				.join(''),
		)
		.join('');
}

export function formatSafeError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return redactCredentialsInText(raw);
}

function sanitizeContextValue(value: unknown): unknown {
	if (typeof value === 'string') {
		return redactCredentialsInText(value);
	}
	if (value instanceof Error) {
		return redactCredentialsInText(value.message);
	}
	if (Array.isArray(value)) {
		return value.map(sanitizeContextValue);
	}
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = sanitizeContextValue(v);
		}
		return out;
	}
	return value;
}

export interface RotatorLogger {
	warn(message: string, context?: Record<string, unknown>): void;
}

export function createStderrLogger(): RotatorLogger {
	return {
		warn(message, context) {
			const safeMessage = redactCredentialsInText(message);
			const safeContext = context ? (sanitizeContextValue(context) as Record<string, unknown>) : undefined;
			const entry = {
				level: 'warn',
				time: new Date().toISOString(),
				msg: safeMessage,
				...safeContext,
			};
			process.stderr.write(`${JSON.stringify(entry)}\n`);
		},
	};
}
