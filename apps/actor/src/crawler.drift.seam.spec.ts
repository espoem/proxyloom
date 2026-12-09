import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metrics } from '@opentelemetry/api';
import {
	AggregationTemporality,
	type DataPoint,
	InMemoryMetricExporter,
	MeterProvider,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type CrawlSummary } from './crawler.js';
import { EMA_SOURCE } from './ema.js';
import { NRPZS_SOURCE } from './nrpzs.js';
import { createMedicineValidator, createRecordValidator } from './record-validator.js';
import { evaluateOutcome } from './outcome.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

// A page that is not what the extractor expects: a detail page read as a list, and a list page read as a detail.
const DETAIL_PAGE = '/detail-1001-ordinace-praktickeho-lekare-hlavni.html';
const LIST_PAGE = '/poskytovatele/strana-2/';

describe('layout drift guard', () => {
	let fixture: FixtureServer;
	let upstream: TestUpstream;
	let rotator: RunningRotator;
	let storageDir: string;
	let emptyList: CrawlSummary;
	let blankDetail: CrawlSummary;
	let blankMedicine: CrawlSummary;
	const warnings: { message: string; data?: Record<string, unknown> }[] = [];
	const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
	const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });

	const run = (source: typeof NRPZS_SOURCE, options: object, validate: (candidate: unknown) => never) =>
		crawlSource(source, {
			proxyUrl: rotator.url,
			maxRecords: 100,
			validate,
			sink: { push: () => Promise.resolve() },
			logger: { info() {}, warning: (message, data) => warnings.push({ message, ...(data ? { data } : {}) }) },
			userAgent: 'proxyloom-actor-test/0.0',
			...options,
		});

	beforeAll(async () => {
		metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
		storageDir = mkdtempSync(join(tmpdir(), 'actor-seam-drift-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		fixture = await startFixtureServer({ recordRequests: true });
		upstream = await startTestUpstream('upstream-a');
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstream.url,
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: '127.0.0.1=50/s,localhost=50/s',
		});
		const validateProvider = createRecordValidator() as (candidate: unknown) => never;
		emptyList = await run(NRPZS_SOURCE, { startUrl: `${fixture.origin}${DETAIL_PAGE}` }, validateProvider);
		blankDetail = await run(NRPZS_SOURCE, { detailUrls: [`${fixture.origin}${LIST_PAGE}`] }, validateProvider);
		blankMedicine = await run(
			EMA_SOURCE,
			{ detailUrls: [`http://localhost:${new URL(fixture.origin).port}/en/medicines/human/EPAR/`] },
			createMedicineValidator() as (candidate: unknown) => never,
		);
	}, 60_000);

	afterAll(async () => {
		await rotator?.close();
		await upstream?.close();
		await fixture?.close();
		rmSync(storageDir, { recursive: true, force: true });
		metrics.disable();
	});

	it('counts a list page that links no detail page, and fails the run on it', () => {
		expect(emptyList).toMatchObject({ recordsPushed: 0, emptyListPages: 1, driftedDetailPages: 0 });
		expect(evaluateOutcome(emptyList, false)).toMatchObject({ failed: true });
		expect(evaluateOutcome(emptyList, false).statusMessage).toMatch(/layout drift.*list page/);
	});

	it('logs a structured warning for the empty list page with the path only', () => {
		expect(warnings).toContainEqual({
			message: 'Layout drift',
			data: { source: 'NRPZS', page: 'list', url: DETAIL_PAGE, detailLinks: 0 },
		});
	});

	it('counts a detail page that misses required fields and names them without their values', () => {
		expect(blankDetail).toMatchObject({ recordsPushed: 0, driftedDetailPages: 1, emptyListPages: 0 });
		expect(warnings).toContainEqual({
			message: 'Layout drift',
			data: {
				source: 'NRPZS',
				page: 'detail',
				url: LIST_PAGE,
				missingFields: [
					'ico',
					'place_of_care_id',
					'provider_type',
					'specialties',
					'address.region',
					'address.district',
					'address.postal_code',
				],
			},
		});
		expect(evaluateOutcome(blankDetail, false).failed).toBe(true);
	});

	it('guards EMA the same way', () => {
		expect(blankMedicine).toMatchObject({ recordsPushed: 0, driftedDetailPages: 1 });
		const drift = warnings.filter(
			(warning) => warning.message === 'Layout drift' && warning.data?.['source'] === 'EMA',
		);
		expect(drift).toHaveLength(1);
		// The page's own `h1` still gives a name, so every other required field is reported missing.
		expect(drift[0]?.data?.['missingFields']).toEqual(EMA_SOURCE.requiredFields.filter((field) => field !== 'name'));
	});

	it('counts every drifted page in the layout_drift metric, by source and page kind', async () => {
		await reader.forceFlush();
		const points = exporter
			.getMetrics()
			.flatMap((resource) => resource.scopeMetrics)
			.flatMap((scope) => scope.metrics)
			.filter((metric) => metric.descriptor.name === 'proxyloom.actor.layout_drift')
			.flatMap((metric) => metric.dataPoints as DataPoint<number>[])
			.map((point) => ({ ...point.attributes, value: point.value }));
		expect(points).toEqual(
			expect.arrayContaining([
				{ source: 'NRPZS', page: 'list', value: 1 },
				{ source: 'NRPZS', page: 'detail', value: 1 },
				{ source: 'EMA', page: 'detail', value: 1 },
			]),
		);
	});
});
