import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { createRecordValidator } from './record-validator.js';
import { startRotator } from './rotator-runtime.js';

const LIST = `<h1>List</h1>${[1, 2, 3, 4].map((id) => `<a class="button" href="/detail-${id}-x.html">detail</a>`).join('')}`;

interface Run {
	readonly summary: CrawlSummary;
	readonly detailPaths: string[];
	readonly warnings: string[];
}

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
	await Promise.all(cleanups.map((cleanup) => cleanup()));
});

/** Crawls a Source whose detail pages answer 429, through the Actor's rotator started with `rotatorEnv` only. */
async function crawlRateLimitedSource(rotatorEnv: Record<string, string>): Promise<Run> {
	const storageDir = mkdtempSync(join(tmpdir(), 'actor-seam-429-'));
	process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
	const paths: string[] = [];
	const warnings: string[] = [];
	const server: Server = createServer((req, res) => {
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
	const upstream: TestUpstream = await startTestUpstream('upstream-a');
	const rotator = await startRotator({
		ROTATOR_UPSTREAMS: upstream.url,
		ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
		ROTATOR_RATE: '127.0.0.1=1000/s:burst=100',
		...rotatorEnv,
	});
	cleanups.push(async () => {
		await rotator.close();
		await upstream.close();
		await new Promise((resolve) => server.close(resolve));
		rmSync(storageDir, { recursive: true, force: true });
	});
	const summary = await crawlSource(NRPZS_SOURCE, {
		startUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/list`,
		proxyUrl: rotator.url,
		maxRecords: 100,
		maxConcurrency: 1,
		validate: createRecordValidator(),
		sink: { push: () => Promise.resolve() },
		logger: { info() {}, warning: (message) => warnings.push(message) },
		userAgent: 'proxyloom-actor-test/0.0',
	});
	return { summary, detailPaths: paths.filter((path) => path.startsWith('/detail-')), warnings };
}

// A Source that answers 429 is asked to slow down. The crawler must not retry that request and must stop.
describe('a Source that answers 429', () => {
	it('is asked once under the default rotator configuration, and the crawl stops', async () => {
		// ROTATOR_BACKOFF_MAX_ATTEMPTS is not set: the Actor's rotator defaults it to 0, so a 429 reaches the crawler at once.
		const run = await crawlRateLimitedSource({});
		expect(run.detailPaths).toEqual(['/detail-1-x.html']);
		expect(run.summary).toMatchObject({ requestsFailed: 1, rateLimited: true });
		expect(run.warnings).toContain('Source answered 429 Too Many Requests, stopping the crawl');
	}, 60_000);

	it.each(['', '  '])(
		'is asked once when ROTATOR_BACKOFF_MAX_ATTEMPTS is set to the blank %j',
		async (blank) => {
			const run = await crawlRateLimitedSource({ ROTATOR_BACKOFF_MAX_ATTEMPTS: blank });
			expect(run.detailPaths).toEqual(['/detail-1-x.html']);
		},
		60_000,
	);

	it('is asked again only when an operator raises ROTATOR_BACKOFF_MAX_ATTEMPTS', async () => {
		const run = await crawlRateLimitedSource({
			ROTATOR_BACKOFF_MAX_ATTEMPTS: '2',
			ROTATOR_BACKOFF_BASE_MS: '10',
			ROTATOR_BACKOFF_MAX_MS: '20',
		});
		expect(run.detailPaths.length).toBeGreaterThan(1);
		expect(new Set(run.detailPaths)).toEqual(new Set(['/detail-1-x.html']));
		expect(run.summary.rateLimited).toBe(true);
	}, 60_000);
});
