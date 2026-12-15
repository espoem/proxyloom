import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { ExponentialBackoff, handleWhen, retry } from 'cockatiel';

export interface RecordSink<T = object> {
	push(record: T): Promise<void>;
}

/** The ingest API refuses a body above 200000 bytes (docs/adr/0005); stay under it with room for the envelope. */
export const MAX_BATCH_BYTES = 190_000;
/** The ingest API accepts at most 100 records per batch. */
export const MAX_BATCH_RECORDS = 100;

/** A response that will not change on a retry (bad token, bad batch): the run must fail, not loop. */
export class IngestRejectedError extends Error {
	readonly status: number;
	constructor(status: number) {
		super(`The ingest API rejected a batch with status ${status}`);
		this.name = 'IngestRejectedError';
		this.status = status;
	}
}

class RetryableIngestError extends Error {
	constructor(reason: string) {
		super(`The ingest API could not take a batch (${reason})`);
		this.name = 'RetryableIngestError';
	}
}

/** How a request reaches the ingest API: where, with which token, and how patiently. */
interface IngestConnection {
	/** Origin of the ingest API, no trailing slash. */
	readonly baseUrl: string;
	readonly token: string;
	readonly fetch?: typeof fetch;
	readonly maxAttempts?: number;
	readonly initialDelayMs?: number;
	readonly requestTimeoutMs?: number;
}

interface IngestSinkOptions extends IngestConnection {
	/** `/ingest` for NRPZS, `/ingest/medicines` for EMA. */
	readonly path: '/ingest' | '/ingest/medicines';
	/** The run's one crawl time: it is the first half of the ordering key, so every batch of the run carries it. */
	readonly crawledAt: Date;
}

/** The Actor's last call of a run (`POST /ingest/finished`, the body of `crawl.finished.v1`'s data). */
interface CrawlFinishedNotice {
	/** Lowercase letters, digits and dashes, at most 63: it names the accuracy evaluation of the run. */
	readonly crawlId: string;
	readonly crawledAt: Date;
	readonly finishedAt: Date;
	readonly providersSent: number;
	readonly medicinesSent: number;
}

/** Tells the ingest API that the run has delivered everything it will deliver, which starts the accuracy evaluation. */
export async function announceCrawlFinished(connection: IngestConnection, notice: CrawlFinishedNotice): Promise<void> {
	await postJson(
		connection,
		'/ingest/finished',
		JSON.stringify({
			crawl_id: notice.crawlId,
			crawled_at: notice.crawledAt.toISOString(),
			finished_at: notice.finishedAt.toISOString(),
			providers_sent: notice.providersSent,
			medicines_sent: notice.medicinesSent,
		}),
	);
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).byteLength;

/**
 * Delivers records to the ingest API in batches. `push` only buffers until a batch is full; `flush` sends what is left.
 * The record position (`sequence_start + index`) is the second half of the ordering key, so a failed send keeps the
 * batch intact and its position, and the retry posts the identical body, which the ingest API treats as a no-op.
 * The token is sent in the Authorization header only and never appears in a message.
 */
export class IngestSink implements RecordSink<object> {
	#buffer: string[] = [];
	#bufferBytes = 0;
	#nextSequence = 0;
	#sent = 0;
	readonly #options: IngestSinkOptions;
	readonly #envelopeBytes: number;

	constructor(options: IngestSinkOptions) {
		this.#options = options;
		// `{"crawled_at":"…","sequence_start":999999999999,"records":[]}`: the fixed part of every body.
		this.#envelopeBytes = byteLength(
			JSON.stringify({ crawled_at: options.crawledAt.toISOString(), sequence_start: 999_999_999_999, records: [] }),
		);
	}

	get recordsSent(): number {
		return this.#sent;
	}

	async push(record: object): Promise<void> {
		const json = JSON.stringify(record);
		const size = byteLength(json) + 1;
		if (this.#envelopeBytes + size > MAX_BATCH_BYTES) {
			throw new RangeError('A record is larger than one ingest batch can carry');
		}
		if (this.#buffer.length >= MAX_BATCH_RECORDS || this.#envelopeBytes + this.#bufferBytes + size > MAX_BATCH_BYTES) {
			await this.flush();
		}
		this.#buffer.push(json);
		this.#bufferBytes += size;
	}

	/** Sends the buffered records as one batch. A failure leaves the buffer untouched so the next call retries it. */
	async flush(): Promise<void> {
		if (this.#buffer.length === 0) {
			return;
		}
		const count = this.#buffer.length;
		const body = `{"crawled_at":${JSON.stringify(this.#options.crawledAt.toISOString())},"sequence_start":${this.#nextSequence},"records":[${this.#buffer.join(',')}]}`;
		await postJson(this.#options, this.#options.path, body);
		this.#buffer = [];
		this.#bufferBytes = 0;
		this.#nextSequence += count;
		this.#sent += count;
	}
}

async function postJson(connection: IngestConnection, path: string, body: string): Promise<void> {
	const { baseUrl, token, maxAttempts = 4, initialDelayMs = 500, requestTimeoutMs = 30_000 } = connection;
	const send = connection.fetch ?? fetch;
	const policy = retry(
		handleWhen((error) => error instanceof RetryableIngestError),
		{
			maxAttempts: maxAttempts - 1,
			backoff: new ExponentialBackoff({ initialDelay: initialDelayMs, maxDelay: 10_000 }),
		},
	);
	await policy.execute(async () => {
		// A CLIENT span per attempt: ingest's server span becomes its child, so the trace shows the hop. The registered
		// propagator writes `traceparent`; without one the header is absent and the request still succeeds.
		const span = trace.getTracer('proxyloom-actor').startSpan('ingest batch', {
			kind: SpanKind.CLIENT,
			attributes: { 'url.path': path },
		});
		const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
		propagation.inject(trace.setSpan(context.active(), span), headers);
		try {
			let response: Response;
			try {
				response = await send(`${baseUrl}${path}`, {
					method: 'POST',
					headers,
					body,
					signal: AbortSignal.timeout(requestTimeoutMs),
				});
			} catch {
				// Neither the message nor the cause is kept: a transport error can name the request.
				throw new RetryableIngestError('network error or timeout');
			}
			await response.body?.cancel();
			if (response.ok) {
				return;
			}
			if (response.status === 429 || response.status >= 500) {
				throw new RetryableIngestError(`status ${response.status}`);
			}
			throw new IngestRejectedError(response.status);
		} catch (error) {
			span.setStatus({ code: SpanStatusCode.ERROR });
			throw error;
		} finally {
			span.end();
		}
	});
}
