import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import * as z from 'zod/mini';

/** One EventBridge entry holds one CloudEvent, so the ingest service caps a body (its MAX_BODY_BYTES, default 200000). */
const MAX_BATCH_BYTES = 150_000;
/** The ingest contract allows at most 100 records a batch. */
const MAX_BATCH_RECORDS = 100;

const envSchema = z.object({
	INGEST_URL: z.url({ protocol: /^https?$/, error: 'INGEST_URL must be an http: or https: URL' }),
	INGEST_TOKEN: z.string().check(
		z.minLength(1),
		z.refine((token) => !/[\s\p{Cc}]/u.test(token), {
			error: 'INGEST_TOKEN must not contain whitespace or control characters',
		}),
	),
});

export interface IngestTarget {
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

export interface IngestSink<T> {
	push(record: T): Promise<void>;
	/** Sends what is buffered. Rejects when the ingest service does not accept a batch. */
	flush(): Promise<void>;
}

export interface IngestSinkOptions {
	readonly target: IngestTarget;
	/** `/ingest` for NRPZS provider records, `/ingest/medicines` for EMA medicine records. */
	readonly path: '/ingest' | '/ingest/medicines';
	/** The crawl time of the run, RFC 3339 with an offset. Every batch of the run carries the same value. */
	readonly crawledAt: string;
	readonly fetch?: typeof fetch;
}

/**
 * Batches records to the ingest service. Each request carries the W3C `traceparent` of the active context, written by
 * the registered propagator (never by hand). Without a registered propagator the header is simply absent and the
 * request still succeeds.
 */
export function createIngestSink<T extends object>(options: IngestSinkOptions): IngestSink<T> {
	const doFetch = options.fetch ?? fetch;
	const endpoint = new URL(
		options.path.replace(/^\//, ''),
		options.target.url.endsWith('/') ? options.target.url : `${options.target.url}/`,
	);
	let buffer: string[] = [];
	let bufferBytes = 0;
	let sequence = 0;

	async function send(serialized: string[]): Promise<void> {
		// A CLIENT span per batch: ingest's server span becomes its child, so the trace shows the hop.
		const span = trace.getTracer('proxyloom-actor').startSpan('ingest batch', {
			kind: SpanKind.CLIENT,
			attributes: { 'proxyloom.records': serialized.length, 'url.path': options.path },
		});
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			'x-ingest-token': options.target.token,
		};
		propagation.inject(trace.setSpan(context.active(), span), headers);
		const body = `{"crawled_at":${JSON.stringify(options.crawledAt)},"sequence_start":${sequence},"records":[${serialized.join(',')}]}`;
		try {
			const response = await doFetch(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(30_000) });
			// Drain the body so the connection is reused. Its text is never logged: it may echo input.
			await response.arrayBuffer();
			if (response.status !== 202) {
				throw new Error(`Ingest refused a batch with status ${response.status}`);
			}
			sequence += serialized.length;
		} catch (error) {
			span.setStatus({ code: SpanStatusCode.ERROR });
			throw error;
		} finally {
			span.end();
		}
	}

	async function flush(): Promise<void> {
		while (buffer.length > 0) {
			const batch = buffer;
			await send(batch);
			buffer = buffer.slice(batch.length);
			bufferBytes = buffer.reduce((sum, item) => sum + Buffer.byteLength(item) + 1, 0);
		}
	}

	return {
		async push(record) {
			const serialized = JSON.stringify(record);
			const size = Buffer.byteLength(serialized) + 1;
			if (buffer.length > 0 && (buffer.length >= MAX_BATCH_RECORDS || bufferBytes + size > MAX_BATCH_BYTES)) {
				await flush();
			}
			buffer.push(serialized);
			bufferBytes += size;
		},
		flush,
	};
}
