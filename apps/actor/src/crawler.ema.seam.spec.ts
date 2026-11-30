import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MedicineRecord, ProviderRecord } from '@espoem/proxyloom-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer, type RecordedRequest } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { EMA_SOURCE } from './ema.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { createMedicineValidator, createRecordValidator } from './record-validator.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

// The rotator limits per host name, so the one fixture server plays two hosts: NRPZS as 127.0.0.1 and EMA as localhost.
const NRPZS_RATE_PER_SECOND = 10;
const EMA_RATE_PER_SECOND = 2;
const GAP_TOLERANCE_MS = 40;

function minGap(requests: readonly RecordedRequest[]): number {
	const arrivals = requests.map((request) => request.atMs).toSorted((a, b) => a - b);
	return Math.min(...arrivals.slice(1).map((time, index) => time - (arrivals[index] ?? 0)));
}

describe('EMA crawl through the rotator, next to NRPZS, with a limit of its own', () => {
	let fixture: FixtureServer;
	let upstream: TestUpstream;
	let rotator: RunningRotator;
	let storageDir: string;
	let nrpzsOrigin: string;
	let emaOrigin: string;
	const nrpzsRecords: ProviderRecord[] = [];
	const medicines: MedicineRecord[] = [];
	const warnings: { message: string; data?: Record<string, unknown> }[] = [];
	let nrpzsSummary: CrawlSummary;
	let emaSummary: CrawlSummary;

	beforeAll(async () => {
		storageDir = mkdtempSync(join(tmpdir(), 'actor-ema-seam-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		fixture = await startFixtureServer({ recordRequests: true });
		const { port } = new URL(fixture.origin);
		nrpzsOrigin = `http://127.0.0.1:${port}`;
		emaOrigin = `http://localhost:${port}`;
		upstream = await startTestUpstream('upstream-a');
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstream.url,
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: `127.0.0.1=${NRPZS_RATE_PER_SECOND}/s:burst=1,localhost=${EMA_RATE_PER_SECOND}/s:burst=1`,
		});
		const common = {
			proxyUrl: rotator.url,
			maxRecords: 100,
			logger: {
				info() {},
				warning: (message: string, data?: Record<string, unknown>) =>
					warnings.push({ message, ...(data ? { data } : {}) }),
			},
			userAgent: 'proxyloom-actor-test/0.0',
		};
		nrpzsSummary = await crawlSource(NRPZS_SOURCE, {
			...common,
			startUrl: `${nrpzsOrigin}/poskytovatele/`,
			validate: createRecordValidator(),
			sink: { push: (record) => Promise.resolve(void nrpzsRecords.push(record)) },
		});
		emaSummary = await crawlSource(EMA_SOURCE, {
			...common,
			startUrl: `${emaOrigin}/en/medicines/human/EPAR/`,
			validate: createMedicineValidator(),
			sink: { push: (record) => Promise.resolve(void medicines.push(record)) },
		});
	}, 90_000);

	afterAll(async () => {
		await rotator?.close();
		await upstream?.close();
		await fixture?.close();
		rmSync(storageDir, { recursive: true, force: true });
	});

	it('pushes every valid EPAR record and only those, keyed by product number', () => {
		expect(medicines.map((medicine) => medicine.product_number).toSorted()).toEqual([
			'EMEA/H/C/000481',
			'EMEA/H/C/003820',
			'EMEA/H/C/004174',
			'EMEA/H/C/005422',
			'EMEA/H/C/005735',
		]);
		expect(emaSummary).toMatchObject({ recordsPushed: 5, recordsInvalid: 2, requestsFailed: 0 });
	});

	it('still crawls NRPZS as before in the same run', () => {
		expect(nrpzsSummary.recordsPushed).toBe(5);
		expect(nrpzsRecords.map((record) => record.ico).toSorted()).toContain('00064165');
	});

	it('stores the EMA notice with every record and the page it came from', () => {
		for (const medicine of medicines) {
			expect(medicine.acknowledgement).toEqual({
				source: 'ema',
				licence: 'EMA legal notice',
				notice_url: 'https://www.ema.europa.eu/en/about-us/legal-notice',
				credited_to: 'European Medicines Agency',
			});
			expect(medicine.epar_url).toMatch(new RegExp(`^${emaOrigin}/en/medicines/human/EPAR/[a-z-]+/$`));
		}
	});

	it('counts and logs the invalid EPAR pages without their values, and does not push them', () => {
		const emaWarnings = warnings.filter((warning) => warning.message.includes('medicine.record.v1'));
		expect(emaWarnings).toHaveLength(2);
		const logged = JSON.stringify(emaWarnings);
		expect(logged).toContain('pattern');
		expect(logged).toContain('enum');
		expect(logged).not.toContain('Example Pharma');
		expect(medicines.some((medicine) => medicine.product_number === 'EMEA/H/C/000000')).toBe(false);
	});

	it('fetches the EMA robots.txt and never requests the disallowed path', () => {
		const emaRequests = fixture.requests.filter((request) => request.host === 'localhost');
		const paths = emaRequests.map((request) => request.path);
		expect(paths).toContain('/robots.txt');
		expect(paths.some((path) => path.startsWith('/en/internal/'))).toBe(false);
		expect(emaSummary.skippedByRobots).toEqual([`${emaOrigin}/en/internal/export/`]);
	});

	it('sends every EMA request, robots.txt included, through the upstream behind the rotator', () => {
		const emaRequests = fixture.requests.filter((request) => request.host === 'localhost');
		// robots.txt, two list pages and seven EPAR pages.
		expect(emaRequests).toHaveLength(10);
		for (const request of emaRequests) {
			expect(request.headers['via']).toBe('1.1 upstream-a');
			expect(request.headers['user-agent']).toBe('proxyloom-actor-test/0.0');
		}
	});

	it('spaces the requests of each host by that host own emission interval', () => {
		const nrpzs = fixture.requests.filter((request) => request.host === '127.0.0.1');
		const ema = fixture.requests.filter((request) => request.host === 'localhost');
		expect(minGap(nrpzs)).toBeGreaterThanOrEqual(1_000 / NRPZS_RATE_PER_SECOND - GAP_TOLERANCE_MS);
		expect(minGap(ema)).toBeGreaterThanOrEqual(1_000 / EMA_RATE_PER_SECOND - GAP_TOLERANCE_MS);
		// The EMA limit is the stricter one, so a gap below it proves the hosts were not sharing one limit.
		expect(minGap(nrpzs)).toBeLessThan(1_000 / EMA_RATE_PER_SECOND);
	});
});
