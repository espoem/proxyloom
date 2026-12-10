import { noWhitespaceOrControl } from '@proxyloom/rotator';
import * as z from 'zod/mini';

const envSchema = z.object({
	INGEST_URL: z.url({ protocol: /^https?$/, error: 'INGEST_URL must be an http: or https: URL' }),
	INGEST_TOKEN: z
		.string()
		.check(z.minLength(1), noWhitespaceOrControl('INGEST_TOKEN must not contain whitespace or control characters')),
});

interface IngestTarget {
	/** Base URL of the ingest service. */
	readonly url: string;
	readonly token: string;
}

/**
 * The ingest service the run forwards to: `INGEST_URL` and `INGEST_TOKEN`. Both absent means "do not forward".
 * One without the other is a configuration error. The message names variables, never values.
 */
export function parseIngestTarget(env: Readonly<Record<string, string | undefined>>): IngestTarget | undefined {
	const url = env['INGEST_URL']?.trim();
	const token = env['INGEST_TOKEN'];
	if (!url && !token) {
		return undefined;
	}
	const result = z.safeParse(envSchema, { INGEST_URL: url, INGEST_TOKEN: token });
	if (!result.success) {
		throw new RangeError(`Invalid ingest configuration: ${z.prettifyError(result.error)}`);
	}
	return { url: result.data.INGEST_URL, token: result.data.INGEST_TOKEN };
}
