import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, MAX_RESPONSE_BYTES, type CrawlSummary, type SourceAdapter } from './crawler.js';
import { startRotator } from './rotator-runtime.js';

// The limits the crawler keeps on a Source, measured at the Source's own server through the Actor's rotator.

const ADAPTER: SourceAdapter = {
	name: 'TEST',
	contract: 'test.record.v1',
	detailLinkSelector: 'a.detail',
	listLinkSelector: 'a.next',
	requiredFields: [],
	optionalFields: [],
	extract: ($) => ({ name: $('h1').text() }),
};

type Handler = (request: IncomingMessage, response: ServerResponse, port: number) => void;

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
	await Promise.all(cleanups.map((cleanup) => cleanup()));
});

const html = (body: string) => `<html><body>${body}</body></html>`;
const detailLinks = (count: number) =>
	html(Array.from({ length: count }, (_, i) => `<a class="detail" href="/detail-${i + 1}">d</a>`).join(''));

async function crawl(handler: Handler, options: { maxRequests?: number; startPath?: string } = {}) {
	process.env['CRAWLEE_STORAGE_DIR'] = mkdtempSync(join(tmpdir(), 'actor-seam-limits-'));
	const storageDir = process.env['CRAWLEE_STORAGE_DIR'];
	const paths: string[] = [];
	const warnings: string[] = [];
	const records: unknown[] = [];
	const server: Server = createServer((request, response) => {
		paths.push(request.url ?? '');
		if (request.url === '/robots.txt') {
			response.writeHead(404).end();
			return;
		}
		handler(request, response, (server.address() as AddressInfo).port);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const upstream: TestUpstream = await startTestUpstream('upstream-a');
	const rotator = await startRotator({
		ROTATOR_UPSTREAMS: upstream.url,
		ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
		ROTATOR_RATE: '127.0.0.1=1000/s:burst=100,localhost=1000/s:burst=100',
	});
	cleanups.push(async () => {
		await rotator.close();
		await upstream.close();
		await new Promise((resolve) => server.close(resolve));
		rmSync(storageDir, { recursive: true, force: true });
	});
	const port = (server.address() as AddressInfo).port;
	const summary: CrawlSummary = await crawlSource(ADAPTER, {
		startUrl: `http://127.0.0.1:${port}${options.startPath ?? '/list'}`,
		proxyUrl: rotator.url,
		maxRecords: 100,
		maxConcurrency: 4,
		...(options.maxRequests === undefined ? {} : { maxRequests: options.maxRequests }),
		validate: (candidate) => ({ valid: true, record: candidate as never }),
		sink: {
			push: (record) => {
				records.push(record);
				return Promise.resolve();
			},
		},
		logger: { info() {}, warning: (message) => warnings.push(message) },
		userAgent: 'proxyloom-actor-test/0.0',
	});
	const sent = paths.filter((path) => path !== '/robots.txt');
	return { summary, sent, warnings, records };
}

const page = (response: ServerResponse, body: string, headers: Record<string, string> = {}) =>
	response.writeHead(200, { 'content-type': 'text/html', ...headers }).end(body);

describe('maxRequests', () => {
	it.each([500, 503, 403, 401, 404])(
		'caps the requests the Source receives, retries included, when its detail pages answer %i',
		async (status) => {
			const run = await crawl(
				(request, response) =>
					request.url === '/list' ? page(response, detailLinks(6)) : response.writeHead(status).end('no'),
				{ maxRequests: 4 },
			);
			expect(run.sent.length).toBeLessThanOrEqual(4);
			expect(run.sent[0]).toBe('/list');
		},
		60_000,
	);

	it('sends nothing past the cap on a Source that answers, and the pages it read are kept', async () => {
		const run = await crawl(
			(request, response) =>
				request.url === '/list' ? page(response, detailLinks(6)) : page(response, html('<h1>x</h1>')),
			{ maxRequests: 3 },
		);
		expect(run.sent.length).toBe(3);
		expect(run.summary.requestsFailed).toBe(0);
		expect(run.records).toHaveLength(2);
	}, 60_000);
});

describe('an empty list page', () => {
	it('stops the crawl instead of walking its pager', async () => {
		const run = await crawl((request, response) => {
			const n = Number(/page=(\d+)/.exec(request.url ?? '')?.[1] ?? 0);
			page(response, html(`<a class="next" href="/list?page=${n + 1}">next</a>`));
		});
		expect(run.summary).toMatchObject({ emptyListPages: 1, recordsPushed: 0 });
		expect(run.sent).toEqual(['/list']);
	}, 60_000);
});

describe('a redirect to another origin', () => {
	it('is not read: the page counts as a failed request and gives no record', async () => {
		const run = await crawl((request, response, port) => {
			if (request.url === '/list') {
				page(response, detailLinks(1));
			} else if (request.url === '/detail-1') {
				response.writeHead(302, { location: `http://localhost:${port}/elsewhere` }).end();
			} else {
				page(response, html('<h1>elsewhere</h1>'));
			}
		});
		expect(run.records).toEqual([]);
		expect(run.summary.requestsFailed).toBe(1);
	}, 60_000);
});

describe('a response over the size cap', () => {
	it('is refused when its length is declared', async () => {
		const run = await crawl((request, response) =>
			request.url === '/list'
				? page(response, detailLinks(1))
				: page(response, `<h1>${'a'.repeat(MAX_RESPONSE_BYTES + 10)}</h1>`),
		);
		expect(run.records).toEqual([]);
		expect(run.summary.requestsFailed).toBe(1);
	}, 60_000);

	it('is refused when it is streamed without a length', async () => {
		const run = await crawl((request, response) => {
			if (request.url === '/list') {
				page(response, detailLinks(1));
				return;
			}
			response.writeHead(200, { 'content-type': 'text/html' });
			const chunk = 'a'.repeat(256 * 1024);
			response.write('<h1>');
			for (let i = 0; i < 12; i += 1) response.write(chunk);
			response.end('</h1>');
		});
		expect(run.records).toEqual([]);
		expect(run.summary.requestsFailed).toBe(1);
	}, 60_000);
});

describe('the charset a response declares', () => {
	it('is the one the page is decoded with', async () => {
		// "Šiľkov" in windows-1250: 0x8A is Š and 0xBE is ľ.
		const body = Buffer.concat([
			Buffer.from('<h1>'),
			Buffer.from([0x8a]),
			Buffer.from('i'),
			Buffer.from([0xbe]),
			Buffer.from('kov</h1>'),
		]);
		const run = await crawl((request, response) =>
			request.url === '/list'
				? page(response, detailLinks(1))
				: response.writeHead(200, { 'content-type': 'text/html; charset=windows-1250' }).end(body),
		);
		expect(run.records).toEqual([{ name: 'Šiľkov' }]);
	}, 60_000);
});
