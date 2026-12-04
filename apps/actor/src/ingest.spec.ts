import { context, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIngestSink, parseIngestTarget } from './ingest.js';
import { startActorTelemetry } from './telemetry.js';

interface Seen {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: { crawled_at: string; sequence_start: number; records: unknown[] };
}

function fakeFetch(status = 202): { fetch: typeof fetch; seen: Seen[] } {
	const seen: Seen[] = [];
	const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
		seen.push({
			url: String(input),
			headers: init?.headers as Record<string, string>,
			body: JSON.parse(String(init?.body)) as Seen['body'],
		});
		return new Response('{}', { status });
	}) as typeof fetch;
	return { fetch: fetchImpl, seen };
}

const TARGET = { url: 'http://ingest:8080', token: 'secret-token' };
const CRAWLED_AT = '2026-12-04T10:00:00.000Z';

describe('parseIngestTarget', () => {
	it('returns undefined when neither variable is set', () => {
		expect(parseIngestTarget({})).toBeUndefined();
		expect(parseIngestTarget({ INGEST_URL: ' ', INGEST_TOKEN: '' })).toBeUndefined();
	});

	it('reads a valid pair', () => {
		expect(parseIngestTarget({ INGEST_URL: 'http://ingest:8080', INGEST_TOKEN: 't' })).toEqual({
			url: 'http://ingest:8080',
			token: 't',
		});
	});

	it.each([
		['URL without a token', { INGEST_URL: 'http://ingest:8080' }],
		['token without a URL', { INGEST_TOKEN: 't' }],
		['a non-http URL', { INGEST_URL: 'file:///etc/passwd', INGEST_TOKEN: 't' }],
		['a token with a newline', { INGEST_URL: 'http://ingest', INGEST_TOKEN: 'a\nb' }],
		['a token with a C1 control', { INGEST_URL: 'http://ingest', INGEST_TOKEN: 'a\u0085b' }],
		['a whitespace-only token', { INGEST_URL: 'http://ingest', INGEST_TOKEN: '   ' }],
	])('refuses %s without echoing the token', (_name, env) => {
		expect(() => parseIngestTarget(env)).toThrow(RangeError);
		expect(() => parseIngestTarget(env)).not.toThrow(/secret|a\nb/);
	});
});

describe('createIngestSink', () => {
	afterEach(() => {
		trace.disable();
		propagation.disable();
	});

	it('posts records in batches of at most 100 with the run crawl time and running sequence_start', async () => {
		const { fetch: fetchImpl, seen } = fakeFetch();
		const sink = createIngestSink<object>({ target: TARGET, path: '/ingest', crawledAt: CRAWLED_AT, fetch: fetchImpl });
		for (let index = 0; index < 250; index += 1) {
			await sink.push({ index });
		}
		await sink.flush();
		expect(seen.map((request) => request.body.records.length)).toEqual([100, 100, 50]);
		expect(seen.map((request) => request.body.sequence_start)).toEqual([0, 100, 200]);
		expect(new Set(seen.map((request) => request.body.crawled_at))).toEqual(new Set([CRAWLED_AT]));
		expect(seen[0]?.url).toBe('http://ingest:8080/ingest');
		expect(seen[0]?.headers['x-ingest-token']).toBe('secret-token');
	});

	it('splits a batch before it passes the body cap and routes medicines to their own path', async () => {
		const { fetch: fetchImpl, seen } = fakeFetch();
		const sink = createIngestSink<object>({
			target: TARGET,
			path: '/ingest/medicines',
			crawledAt: CRAWLED_AT,
			fetch: fetchImpl,
		});
		for (let index = 0; index < 5; index += 1) {
			await sink.push({ big: 'x'.repeat(60_000) });
		}
		await sink.flush();
		expect(seen.length).toBeGreaterThan(1);
		expect(seen.every((request) => JSON.stringify(request.body).length < 150_000 + 200)).toBe(true);
		expect(seen[0]?.url).toBe('http://ingest:8080/ingest/medicines');
		expect(seen.reduce((sum, request) => sum + request.body.records.length, 0)).toBe(5);
	});

	it('sends nothing for an empty run', async () => {
		const { fetch: fetchImpl, seen } = fakeFetch();
		await createIngestSink<object>({
			target: TARGET,
			path: '/ingest',
			crawledAt: CRAWLED_AT,
			fetch: fetchImpl,
		}).flush();
		expect(seen).toEqual([]);
	});

	it('rejects, without the response text, when ingest does not accept a batch, and keeps the records for a retry', async () => {
		const failing = fakeFetch(500);
		const sink = createIngestSink<object>({
			target: TARGET,
			path: '/ingest',
			crawledAt: CRAWLED_AT,
			fetch: failing.fetch,
		});
		await sink.push({ a: 1 });
		await expect(sink.flush()).rejects.toThrow('status 500');
		await expect(sink.flush()).rejects.toThrow('status 500');
		expect(failing.seen).toHaveLength(2);
	});

	it('puts the traceparent of the Actor trace on the request: the trace id of the root span', async () => {
		const exporter = new InMemorySpanExporter();
		const telemetry = startActorTelemetry({}, { spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		const { fetch: fetchImpl, seen } = fakeFetch();
		const sink = createIngestSink<object>({ target: TARGET, path: '/ingest', crawledAt: CRAWLED_AT, fetch: fetchImpl });
		const root = telemetry.tracer.startSpan('crawl run');
		await context.with(trace.setSpan(context.active(), root), async () => {
			await sink.push({ a: 1 });
			await sink.flush();
		});
		root.end();
		// Read before shutdown: the in-memory exporter clears its spans when it shuts down.
		await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(2));
		const [client, rootFinished] = exporter.getFinishedSpans();
		await telemetry.shutdown();
		expect(rootFinished?.name).toBe('crawl run');
		expect(client?.name).toBe('ingest batch');
		expect(client?.spanContext().traceId).toBe(root.spanContext().traceId);
		expect(client?.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
		expect(seen[0]?.headers['traceparent']).toBe(`00-${root.spanContext().traceId}-${client?.spanContext().spanId}-01`);
	});

	it('still succeeds, with no traceparent, when no SDK or propagator is registered', async () => {
		const { fetch: fetchImpl, seen } = fakeFetch();
		const sink = createIngestSink<object>({ target: TARGET, path: '/ingest', crawledAt: CRAWLED_AT, fetch: fetchImpl });
		await sink.push({ a: 1 });
		await sink.flush();
		expect(seen).toHaveLength(1);
		expect(seen[0]?.headers).not.toHaveProperty('traceparent');
	});
});
