import { context, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startActorTelemetry } from './telemetry.js';
import {
	announceCrawlFinished,
	IngestRejectedError,
	IngestSink,
	MAX_BATCH_BYTES,
	MAX_BATCH_RECORDS,
} from './ingest-sink.js';

interface Received {
	readonly path: string;
	readonly authorization: string | undefined;
	readonly body: { crawled_at: string; sequence_start: number; records: { n: number }[] };
	readonly bytes: number;
}

const TOKEN = 'secret-token-0123456789';
const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done)))));

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}

/** A real HTTP server that plays the ingest API; `statuses` is the sequence of answers it gives. */
async function ingestServer(statuses: number[] = []): Promise<{ baseUrl: string; received: Received[] }> {
	const received: Received[] = [];
	const answers = [...statuses];
	const server = createServer((request, response) => {
		void readBody(request).then((text) => {
			const status = answers.shift() ?? 202;
			if (status < 300) {
				received.push({
					path: request.url ?? '',
					authorization: request.headers.authorization,
					body: JSON.parse(text),
					bytes: Buffer.byteLength(text),
				});
			}
			response.writeHead(status, { 'content-type': 'application/problem+json' }).end('{"title":"x"}');
		});
	});
	servers.push(server);
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const crawledAt = new Date('2026-12-04T10:00:00Z');
const sink = (baseUrl: string, extra = {}) =>
	new IngestSink({ baseUrl, path: '/ingest', token: TOKEN, crawledAt, initialDelayMs: 1, ...extra });

describe('IngestSink', () => {
	it('posts one batch with the run time, the position and the bearer token', async () => {
		const { baseUrl, received } = await ingestServer();
		const target = sink(baseUrl);
		await target.push({ n: 1 });
		await target.push({ n: 2 });
		expect(received).toEqual([]);
		await target.flush();
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			path: '/ingest',
			authorization: `Bearer ${TOKEN}`,
			body: { crawled_at: '2026-12-04T10:00:00.000Z', sequence_start: 0, records: [{ n: 1 }, { n: 2 }] },
		});
		expect(target.recordsSent).toBe(2);
	});

	it('numbers the batches continuously and splits at 100 records', async () => {
		const { baseUrl, received } = await ingestServer();
		const target = sink(baseUrl);
		for (let n = 0; n < MAX_BATCH_RECORDS + 5; n++) {
			await target.push({ n });
		}
		await target.flush();
		expect(received.map((batch) => [batch.body.sequence_start, batch.body.records.length])).toEqual([
			[0, 100],
			[100, 5],
		]);
	});

	it('keeps every body under the byte cap, counting multi-byte characters', async () => {
		const { baseUrl, received } = await ingestServer();
		const target = sink(baseUrl);
		for (let n = 0; n < 60; n++) {
			await target.push({ n, name: 'á'.repeat(2_000) });
		}
		await target.flush();
		expect(received.length).toBeGreaterThan(1);
		expect(Math.max(...received.map((batch) => batch.bytes))).toBeLessThanOrEqual(MAX_BATCH_BYTES);
		expect(received.flatMap((batch) => batch.body.records)).toHaveLength(60);
	});

	it('refuses a record that cannot fit one batch', async () => {
		const { baseUrl } = await ingestServer();
		await expect(sink(baseUrl).push({ name: 'x'.repeat(MAX_BATCH_BYTES) })).rejects.toThrow(RangeError);
	});

	it('retries a 503 and a 429 with the identical body, then succeeds', async () => {
		const { baseUrl, received } = await ingestServer([503, 429]);
		const target = sink(baseUrl);
		await target.push({ n: 1 });
		await target.flush();
		expect(received).toHaveLength(1);
		expect(received[0]?.body.sequence_start).toBe(0);
	});

	it('does not retry a 401 and keeps the batch for the caller', async () => {
		const { baseUrl, received } = await ingestServer([401, 202]);
		const target = sink(baseUrl);
		await target.push({ n: 1 });
		await expect(target.flush()).rejects.toBeInstanceOf(IngestRejectedError);
		expect(received).toEqual([]);
		await target.flush();
		expect(received[0]?.body.records).toEqual([{ n: 1 }]);
	});

	it('gives up after the attempts and its error never carries the token or the URL', async () => {
		const { baseUrl } = await ingestServer([500, 500, 500, 500, 500]);
		const target = sink(baseUrl, { maxAttempts: 3 });
		await target.push({ n: 1 });
		const error = await target.flush().then(
			() => undefined,
			(caught: unknown) => caught as Error,
		);
		expect(error).toBeInstanceOf(Error);
		expect(`${error?.message}${error?.stack}`).not.toContain(TOKEN);
		expect(`${error?.message}`).not.toContain(baseUrl);
	});

	it('treats a refused connection as retryable and hides the address', async () => {
		const target = sink('http://127.0.0.1:1', { maxAttempts: 2 });
		await target.push({ n: 1 });
		await expect(target.flush()).rejects.toThrow(/network error or timeout/);
	});

	it('sends nothing when there is nothing buffered', async () => {
		const { baseUrl, received } = await ingestServer();
		await sink(baseUrl).flush();
		expect(received).toEqual([]);
	});

	it('is not changed by a caller that mutates the record after pushing it', async () => {
		const { baseUrl, received } = await ingestServer();
		const record = { n: 1 };
		const target = sink(baseUrl);
		await target.push(record);
		record.n = 99;
		await target.flush();
		expect(received[0]?.body.records).toEqual([{ n: 1 }]);
	});
});

const connection = (baseUrl: string) => ({ baseUrl, token: TOKEN, initialDelayMs: 1 });

describe('announceCrawlFinished', () => {
	const notice = {
		crawlId: '0b9c1f1e-5d62-4a62-9a3b-6a0f8f3f5d11',
		crawledAt,
		finishedAt: new Date('2026-12-04T10:05:00Z'),
		providersSent: 20,
		medicinesSent: 1,
	};

	it('posts the notice to /ingest/finished with the bearer token', async () => {
		const { baseUrl, received } = await ingestServer();
		await announceCrawlFinished(connection(baseUrl), notice);
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			path: '/ingest/finished',
			authorization: `Bearer ${TOKEN}`,
			body: {
				crawl_id: notice.crawlId,
				crawled_at: '2026-12-04T10:00:00.000Z',
				finished_at: '2026-12-04T10:05:00.000Z',
				providers_sent: 20,
				medicines_sent: 1,
			},
		});
	});

	it('sends a crawl id the ingest API accepts: lowercase letters, digits and dashes, at most 63', async () => {
		const { baseUrl, received } = await ingestServer();
		await announceCrawlFinished(connection(baseUrl), notice);
		const body = received[0]?.body as unknown as { crawl_id?: string } | undefined;
		expect(body?.crawl_id).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
	});

	it('retries a 503 and gives up on a 400 without the token or the URL in the error', async () => {
		const { baseUrl, received } = await ingestServer([503, 400]);
		const error = await announceCrawlFinished(connection(baseUrl), notice).then(
			() => undefined,
			(caught: unknown) => caught as Error,
		);
		expect(error).toBeInstanceOf(IngestRejectedError);
		expect(received).toEqual([]);
		expect(`${error?.message}${error?.stack}`).not.toContain(TOKEN);
		expect(`${error?.message}`).not.toContain(baseUrl);
	});
});

const options = (seen: Record<string, string>[]) => ({
	baseUrl: 'https://ingest.example',
	path: '/ingest' as const,
	token: TOKEN,
	crawledAt: new Date('2026-12-04T10:00:00Z'),
	fetch: (async (_url: string, init?: RequestInit) => {
		seen.push(init?.headers as Record<string, string>);
		return new Response('{}', { status: 202 });
	}) as unknown as typeof fetch,
});

describe('IngestSink tracing', () => {
	afterEach(() => {
		trace.disable();
		propagation.disable();
	});

	it('puts the traceparent of the Actor trace on the request: the trace id of the root span', async () => {
		const exporter = new InMemorySpanExporter();
		const telemetry = startActorTelemetry({}, { spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		const seen: Record<string, string>[] = [];
		const traced = new IngestSink(options(seen));
		const root = telemetry.tracer.startSpan('crawl run');
		await context.with(trace.setSpan(context.active(), root), async () => {
			await traced.push({ a: 1 });
			await traced.flush();
		});
		root.end();
		await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(2));
		const [client] = exporter.getFinishedSpans();
		await telemetry.shutdown();
		expect(client?.name).toBe('ingest batch');
		expect(client?.spanContext().traceId).toBe(root.spanContext().traceId);
		expect(seen[0]?.['traceparent']).toBe(`00-${root.spanContext().traceId}-${client?.spanContext().spanId}-01`);
		expect(seen[0]?.['authorization']).toBe(`Bearer ${TOKEN}`);
	});

	it('still succeeds, with no traceparent, when no SDK or propagator is registered', async () => {
		const seen: Record<string, string>[] = [];
		const traced = new IngestSink(options(seen));
		await traced.push({ a: 1 });
		await traced.flush();
		expect(seen).toHaveLength(1);
		expect(seen[0]).not.toHaveProperty('traceparent');
	});
});
