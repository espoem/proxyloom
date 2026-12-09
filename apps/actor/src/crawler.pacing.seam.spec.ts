import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

const INTERVAL_SECS = 0.4;

// The rotator limits what it sees as one request, and an HTTPS Source gets one tunnel for several requests (G-29 live
// run: 7 NRPZS requests in 2 s under a 1 per second limit). The crawler keeps the interval itself.
describe('crawler pacing', () => {
	let fixture: FixtureServer;
	let upstream: TestUpstream;
	let rotator: RunningRotator;
	let storageDir: string;
	let summary: CrawlSummary;

	beforeAll(async () => {
		storageDir = mkdtempSync(join(tmpdir(), 'actor-seam-pacing-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		fixture = await startFixtureServer({ recordRequests: true });
		upstream = await startTestUpstream('upstream-a');
		// A rotator limit far above the pacing, so only the crawler's own interval can space the requests.
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstream.url,
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: '127.0.0.1=1000/s:burst=100',
		});
		summary = await crawlSource(NRPZS_SOURCE, {
			startUrl: `${fixture.origin}/poskytovatele/`,
			proxyUrl: rotator.url,
			maxRecords: 100,
			maxRequests: 4,
			minRequestIntervalSecs: INTERVAL_SECS,
			validate: createRecordValidator(),
			sink: { push: () => Promise.resolve() },
			logger: { info() {}, warning() {} },
			userAgent: 'proxyloom-actor-test/0.0',
		});
	}, 60_000);

	afterAll(async () => {
		await rotator?.close();
		await upstream?.close();
		await fixture?.close();
		rmSync(storageDir, { recursive: true, force: true });
	});

	it('stops at the request limit, list page included', () => {
		expect(summary.requestsSucceeded).toBe(4);
	});

	it('leaves at least the interval between two page requests', () => {
		const pages = fixture.requests.filter((request) => request.path !== '/robots.txt');
		expect(pages.length).toBeGreaterThanOrEqual(4);
		const gaps = pages.slice(1).map((request, index) => request.atMs - (pages[index]?.atMs ?? 0));
		// Timer jitter allows some tens of milliseconds below the interval, never a request pair back to back.
		expect(Math.min(...gaps)).toBeGreaterThanOrEqual(INTERVAL_SECS * 1000 - 150);
	});
});
