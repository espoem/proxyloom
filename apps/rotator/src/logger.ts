/**
 * Redacts credentials (`user:pass@`) from URLs and arbitrary error/log strings so secrets never
 * reach logs, stderr, metrics, or thrown error messages — even when a URL is malformed.
 */
// Everything between `://` and the last `@` of the whitespace-free token is treated as userinfo, so
// passwords containing `/ ? # @ : + =` or percent-escapes cannot leak. Over-redaction is the safe failure.
const SCHEME_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)\S*@/g;
const BARE_USERINFO_RE = /(^|[\s"'])([^/\s"'@:]+:[^/\s"'@]+)@/g;

export function redactCredentialsInText(text: string): string {
	const afterScheme = text.replace(SCHEME_USERINFO_RE, '$1[REDACTED]@');
	return afterScheme.replace(BARE_USERINFO_RE, '$1[REDACTED]@');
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
