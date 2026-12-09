import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderRecord } from '@espoem/proxyloom-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { firstEarlyRequest } from '../fixtures/gcra-schedule.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

const RATE_PER_SECOND = 5;
const EMISSION_INTERVAL_MS = 1_000 / RATE_PER_SECOND;

describe('crawler through the rotator and a proxy upstream pool', () => {
	let fixture: FixtureServer;
	let upstreams: TestUpstream[];
	let rotator: RunningRotator;
	let storageDir: string;
	const records: ProviderRecord[] = [];
	const warnings: { message: string; data?: Record<string, unknown> }[] = [];
	let summary: CrawlSummary;

	beforeAll(async () => {
		storageDir = mkdtempSync(join(tmpdir(), 'actor-seam-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		fixture = await startFixtureServer({ recordRequests: true });
		upstreams = [await startTestUpstream('upstream-a'), await startTestUpstream('upstream-b')];
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstreams.map((upstream) => upstream.url).join(','),
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: `127.0.0.1=${RATE_PER_SECOND}/s`,
		});
		summary = await crawlSource(NRPZS_SOURCE, {
			startUrl: `${fixture.origin}/poskytovatele/`,
			proxyUrl: rotator.url,
			maxRecords: 100,
			validate: createRecordValidator(),
			sink: {
				push(record) {
					records.push(record);
					return Promise.resolve();
				},
			},
			logger: { info() {}, warning: (message, data) => warnings.push({ message, ...(data ? { data } : {}) }) },
			userAgent: 'proxyloom-actor-test/0.0',
		});
	}, 60_000);

	afterAll(async () => {
		await rotator?.close();
		await Promise.all(upstreams?.map((upstream) => upstream.close()) ?? []);
		await fixture?.close();
		rmSync(storageDir, { recursive: true, force: true });
	});

	it('pushes every valid record and only those', () => {
		expect(records.map((record) => `${record.ico}:${record.place_of_care_id}`).toSorted()).toEqual([
			'00064165:1001',
			'25697013:1002',
			'27082512:2001',
			'45678901:1003',
			'60949121:2002',
		]);
		expect(summary.recordsPushed).toBe(5);
	});

	it('carries the district of the list into every record, with its region from the table', () => {
		expect(records).toHaveLength(5);
		for (const record of records) {
			expect(record.address).toMatchObject({ district: 'Hlavní město Praha', region: 'Hlavní město Praha' });
		}
	});

	it('counts and logs the invalid records without their values, and does not push them', () => {
		expect(summary.recordsInvalid).toBe(2);
		const rejections = warnings.filter((warning) => warning.message.includes('provider.record.v1'));
		expect(rejections).toHaveLength(2);
		const logged = JSON.stringify(rejections);
		expect(logged).toContain('checksum');
		expect(logged).not.toContain('Ordinace s chybným IČO');
		for (const { data } of rejections) {
			expect(Object.keys(data ?? {}).toSorted()).toEqual(['issues', 'url']);
			for (const issue of (data?.['issues'] as object[] | undefined) ?? []) {
				expect(Object.keys(issue).toSorted()).toEqual(['path', 'rule']);
			}
		}
		expect(records.some((record) => record.ico === '12345678')).toBe(false);
	});

	it('reports the page without a name as layout drift, once, by path and field name only', () => {
		// 2004 is a page whose required `name` is blank: the guard cannot tell data from layout, so it reports both.
		const drift = warnings.filter((warning) => warning.message === 'Layout drift');
		expect(drift).toEqual([
			{
				message: 'Layout drift',
				data: { source: 'NRPZS', page: 'detail', url: '/detail-2004-bez-nazvu.html', missingFields: ['name'] },
			},
		]);
		expect(summary).toMatchObject({ driftedDetailPages: 1, emptyListPages: 0 });
	});

	it('warns about optional fields a page lacks, by name only, and does not count it as drift', () => {
		const optional = warnings.filter((warning) => warning.message === 'Layout drift in optional fields');
		expect(optional.length).toBeGreaterThan(0);
		for (const { data } of optional) {
			expect(Object.keys(data ?? {}).toSorted()).toEqual(['missingFields', 'page', 'source', 'url']);
			for (const field of (data?.['missingFields'] as string[]) ?? []) {
				expect(NRPZS_SOURCE.optionalFields).toContain(field);
			}
		}
		// Page 2004 is the only drifted page; the pages that lack contacts or geo are valid records.
		expect(summary.driftedDetailPages).toBe(1);
	});

	it('fetches robots.txt and never requests the disallowed path', () => {
		const paths = fixture.requests.map((request) => request.path);
		expect(paths).toContain('/robots.txt');
		expect(paths.some((path) => path.startsWith('/interni/'))).toBe(false);
		expect(summary.skippedByRobots).toEqual([`${fixture.origin}/interni/export/`]);
	});

	it('sends every request, robots.txt included, through an upstream behind the rotator', () => {
		expect(fixture.requests.length).toBeGreaterThanOrEqual(10);
		for (const request of fixture.requests) {
			expect(request.headers['via']).toMatch(/^1\.1 upstream-[ab]$/);
		}
	});

	it('rotates across both upstreams', () => {
		expect(upstreams[0]?.relayed.length).toBeGreaterThan(0);
		expect(upstreams[1]?.relayed.length).toBeGreaterThan(0);
		expect(upstreams.reduce((total, upstream) => total + upstream.relayed.length, 0)).toBe(fixture.requests.length);
	});

	it('releases no request before the GCRA schedule allows it', () => {
		expect(fixture.requests.length).toBeGreaterThanOrEqual(10);
		expect(firstEarlyRequest(fixture.requests, EMISSION_INTERVAL_MS)).toBeUndefined();
	});

	it('requests the crawler user agent, not a default one', () => {
		for (const request of fixture.requests) {
			expect(request.headers['user-agent']).toBe('proxyloom-actor-test/0.0');
		}
	});
});

describe('crawler with a sink that always fails', () => {
	let fixture: FixtureServer;
	let upstream: TestUpstream;
	let rotator: RunningRotator;
	let storageDir: string;
	let summary: CrawlSummary;

	beforeAll(async () => {
		storageDir = mkdtempSync(join(tmpdir(), 'actor-seam-sink-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		fixture = await startFixtureServer({ recordRequests: true });
		upstream = await startTestUpstream('upstream-a');
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstream.url,
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: '127.0.0.1=50/s',
		});
		summary = await crawlSource(NRPZS_SOURCE, {
			startUrl: `${fixture.origin}/poskytovatele/`,
			proxyUrl: rotator.url,
			maxRecords: 100,
			validate: createRecordValidator(),
			sink: { push: () => Promise.reject(new Error('sink outage')) },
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

	it('counts a request whose handler throws as failed only, never also as succeeded', () => {
		// The five valid detail pages fail on every attempt; list pages and the two invalid records still succeed.
		expect(summary.recordsPushed).toBe(0);
		expect(summary.requestsFailed).toBe(5);
		const fetchedPages = new Set(fixture.requests.filter((r) => r.path !== '/robots.txt').map((r) => r.path)).size;
		expect(summary.requestsSucceeded).toBe(fetchedPages - summary.requestsFailed);
	});
});
