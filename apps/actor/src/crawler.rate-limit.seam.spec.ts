import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

const LIST = `<h1>List</h1>${[1, 2, 3, 4].map((id) => `<a class="button" href="/detail-${id}-x.html">detail</a>`).join('')}`;

// A Source that answers 429 is asked to slow down. The crawler must not retry that request and must stop.
describe('a Source that answers 429', () => {
	let server: Server;
	let upstream: TestUpstream;
	let rotator: RunningRotator;
	let storageDir: string;
	let summary: CrawlSummary;
	const paths: string[] = [];
	const warnings: string[] = [];

	beforeAll(async () => {
		storageDir = mkdtempSync(join(tmpdir(), 'actor-seam-429-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		server = createServer((req, res) => {
			paths.push(req.url ?? '');
			if (req.url === '/robots.txt') {
				res.writeHead(404).end();
			} else if (req.url?.startsWith('/detail-')) {
				res.writeHead(429, { 'content-type': 'text/html' }).end('slow down');
			} else {
				res.writeHead(200, { 'content-type': 'text/html' }).end(LIST);
			}
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as { port: number }).port;
		upstream = await startTestUpstream('upstream-a');
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstream.url,
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: '127.0.0.1=1000/s:burst=100',
			ROTATOR_BACKOFF_MAX_ATTEMPTS: '0',
		});
		summary = await crawlSource(NRPZS_SOURCE, {
			startUrl: `http://127.0.0.1:${port}/list`,
			proxyUrl: rotator.url,
			maxRecords: 100,
			maxConcurrency: 1,
			validate: createRecordValidator(),
			sink: { push: () => Promise.resolve() },
			logger: { info() {}, warning: (message) => warnings.push(message) },
			userAgent: 'proxyloom-actor-test/0.0',
		});
	}, 60_000);

	afterAll(async () => {
		await rotator?.close();
		await upstream?.close();
		await new Promise((resolve) => server?.close(resolve));
		rmSync(storageDir, { recursive: true, force: true });
	});

	it('asks for one detail page only and does not go on to the other links', () => {
		// With the rotator's own retries off, the one request is the only one: the crawler neither retries nor goes on.
		expect(paths.filter((path) => path.startsWith('/detail-'))).toEqual(['/detail-1-x.html']);
		expect(summary).toMatchObject({ requestsFailed: 1, rateLimited: true });
	});

	it('logs that it stopped', () => {
		expect(warnings).toContain('Source answered 429 Too Many Requests, stopping the crawl');
	});
});
