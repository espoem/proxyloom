import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MedicineRecord, ProviderRecord } from '@espoem/proxyloom-contracts';
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { createMedicineValidator, createRecordValidator } from './record-validator.js';

// The same images as compose.yaml, pinned by multi-arch index digest.
const TINYPROXY_IMAGE =
	'docker.io/kalaksi/tinyproxy@sha256:722837f29ee6b9f27405b2c10c14f38e84a9f1e1b2ce833b32cebc019329fc4f';
const NODE_IMAGE = 'docker.io/library/node@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5';
const ACTOR_DIR = join(import.meta.dirname, '..');
const MAIN = join(ACTOR_DIR, 'dist', 'main.js');
const USER_AGENT_PREFIX = 'proxyloom-actor/';

interface ActorRun {
	readonly exitCode: number | null;
	/** The signal that ended the process, when it ended by one rather than by exiting. */
	readonly endedBySignal: NodeJS.Signals | null;
	readonly output: string;
	readonly storageDir: string;
}

/** Runs the built Actor the way `apify run` does: a child process with a local storage directory and an INPUT record. */
async function runActor(options: {
	input: Record<string, unknown>;
	env: Record<string, string>;
	killAfterMs?: number;
}): Promise<ActorRun> {
	const storageDir = mkdtempSync(join(tmpdir(), 'actor-storage-'));
	mkdirSync(join(storageDir, 'key_value_stores', 'default'), { recursive: true });
	writeFileSync(join(storageDir, 'key_value_stores', 'default', 'INPUT.json'), JSON.stringify(options.input));
	// An explicit environment: the test process may hold tokens the Actor must never see.
	const child = spawn(process.execPath, [MAIN], {
		cwd: ACTOR_DIR,
		env: {
			PATH: process.env['PATH'] ?? '',
			APIFY_LOCAL_STORAGE_DIR: storageDir,
			CRAWLEE_STORAGE_DIR: storageDir,
			APIFY_DISABLE_OUTDATED_WARNING: '1',
			...options.env,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let output = '';
	child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
	if (options.killAfterMs === 0) {
		child.kill('SIGTERM');
	} else if (options.killAfterMs !== undefined) {
		setTimeout(() => child.kill('SIGTERM'), options.killAfterMs);
	}
	const [exitCode, endedBySignal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
		child.once('close', (code, signal) => resolve([code, signal])),
	);
	return { exitCode, endedBySignal, output, storageDir };
}

/** Asserts the exit code and, on a mismatch, shows the Actor's output in the failure. */
function expectExit(result: ActorRun, exitCode: number): void {
	expect({ exitCode: result.exitCode, output: result.output }).toMatchObject({ exitCode });
}

/** The OUTPUT record the Actor writes when it exits through `Actor.exit()`, or `undefined` when there is none. */
function readOutput(storageDir: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(readFileSync(join(storageDir, 'key_value_stores', 'default', 'OUTPUT'), 'utf8')) as Record<
			string,
			unknown
		>;
	} catch {
		return undefined;
	}
}

function allDatasetItems(storageDir: string): Record<string, unknown>[] {
	const dir = join(storageDir, 'datasets', 'default');
	return readdirSync(dir)
		.filter((name) => /^\d+\.json$/.test(name))
		.toSorted()
		.map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>);
}

/** The NRPZS records of the default dataset (they have `ico`). */
function datasetItems(storageDir: string): ProviderRecord[] {
	return allDatasetItems(storageDir).filter((item) => 'ico' in item) as unknown as ProviderRecord[];
}

/** The EMA records of the default dataset (they have `product_number`). */
function medicineItems(storageDir: string): MedicineRecord[] {
	return allDatasetItems(storageDir).filter((item) => 'product_number' in item) as unknown as MedicineRecord[];
}

/** A real HTTP server that plays the ingest API: it answers 202 (or `finishedStatus` on the end-of-crawl route) and records the calls. */
async function startIngest(finishedStatus = 202): Promise<{
	server: Server;
	url: string;
	calls: { path: string; authorization: string | undefined; body: Record<string, unknown> }[];
}> {
	const calls: { path: string; authorization: string | undefined; body: Record<string, unknown> }[] = [];
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			const path = request.url ?? '';
			calls.push({
				path,
				authorization: request.headers.authorization,
				body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
			});
			response.writeHead(path === '/ingest/finished' ? finishedStatus : 202).end('{}');
		});
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

describe('Actor against tinyproxy and the fixture site in containers', () => {
	let network: StartedNetwork;
	let fixtureContainer: StartedTestContainer;
	let proxies: StartedTestContainer[];
	let run: ActorRun;
	let requestLog: { path: string; headers: Record<string, string> }[];

	beforeAll(async () => {
		network = await new Network().start();
		fixtureContainer = await new GenericContainer(NODE_IMAGE)
			.withNetwork(network)
			.withNetworkAliases('fixture', 'ema-fixture')
			.withBindMounts([{ source: join(ACTOR_DIR, 'fixtures'), target: '/fixture', mode: 'ro' }])
			.withEnvironment({ FIXTURE_HOST: '0.0.0.0', FIXTURE_PORT: '8080', FIXTURE_RECORD_REQUESTS: 'true' })
			.withCommand(['node', '/fixture/server.ts'])
			.withExposedPorts(8080)
			.withWaitStrategy(Wait.forHttp('/robots.txt', 8080))
			.start();
		proxies = await Promise.all(
			[1, 2].map((index) =>
				new GenericContainer(TINYPROXY_IMAGE)
					.withNetwork(network)
					.withNetworkAliases(`tinyproxy-${index}`)
					.withEnvironment({ PORT: '8888', LOG_LEVEL: 'Info' })
					.withExposedPorts(8888)
					.withWaitStrategy(Wait.forListeningPorts())
					.start(),
			),
		);
		const upstreams = proxies.map((proxy) => `http://${proxy.getHost()}:${proxy.getMappedPort(8888)}`).join(',');
		run = await runActor({
			input: {
				startUrl: 'http://fixture:8080/poskytovatele/',
				emaStartUrl: 'http://ema-fixture:8080/en/medicines/human/EPAR/',
				allowFastHostRates: true,
				hostRates: 'fixture=5/s,ema-fixture=2/s',
			},
			// ROTATOR_ALLOW_PRIVATE_TARGETS: the rotator passes the name `fixture` to tinyproxy, which resolves it.
			env: { ROTATOR_UPSTREAMS: upstreams, ROTATOR_ALLOW_PRIVATE_TARGETS: 'true' },
		});
		const log = await fetch(`http://${fixtureContainer.getHost()}:${fixtureContainer.getMappedPort(8080)}/__requests`);
		requestLog = (await log.json()) as typeof requestLog;
	}, 180_000);

	afterAll(async () => {
		await Promise.allSettled([...(proxies ?? []).map((proxy) => proxy.stop()), fixtureContainer?.stop()]);
		await network?.stop();
		if (run) rmSync(run.storageDir, { recursive: true, force: true });
	}, 60_000);

	it('exits 0 and leaves the valid records in the default dataset', () => {
		expectExit(run, 0);
		const records = datasetItems(run.storageDir);
		expect(records.map((record) => record.ico).toSorted()).toEqual([
			'00064165',
			'25697013',
			'27082512',
			'45678901',
			'60949121',
		]);
		const validate = createRecordValidator();
		for (const record of records) {
			expect(validate(record)).toMatchObject({ valid: true });
		}
	});

	it('counts the invalid records in the OUTPUT summary and never pushes them', () => {
		const output = JSON.parse(
			readFileSync(join(run.storageDir, 'key_value_stores', 'default', 'OUTPUT'), 'utf8'),
		) as Record<string, unknown>;
		expect(output).toMatchObject({
			recordsPushed: 5,
			recordsInvalid: 2,
			requestsFailed: 0,
			ema: { recordsPushed: 5, recordsInvalid: 2, requestsFailed: 0 },
		});
		expect(run.output).toContain('Record rejected by provider.record.v1');
		expect(run.output).toContain('Record rejected by medicine.record.v1');
		expect(run.output).not.toContain('chybným');
	});

	it('leaves the EMA records, with their notice, in the default dataset next to the NRPZS ones', () => {
		const medicines = medicineItems(run.storageDir);
		expect(medicines.map((medicine) => medicine.product_number).toSorted()).toEqual([
			'EMEA/H/C/000481',
			'EMEA/H/C/003820',
			'EMEA/H/C/004174',
			'EMEA/H/C/005422',
			'EMEA/H/C/005735',
		]);
		const validate = createMedicineValidator();
		for (const medicine of medicines) {
			expect(validate(medicine)).toMatchObject({ valid: true });
			expect(medicine.acknowledgement.credited_to).toBe('European Medicines Agency');
			expect(medicine.epar_url).toMatch(/^http:\/\/ema-fixture:8080\/en\/medicines\/human\/EPAR\/[a-z-]+\/$/);
		}
	});

	it('crawls EMA under its own host name, skips the disallowed EMA path and goes through tinyproxy', () => {
		const emaRequests = requestLog.filter((request) => request.headers['host']?.startsWith('ema-fixture:'));
		const paths = emaRequests.map((request) => request.path);
		expect(paths).toContain('/robots.txt');
		expect(paths).toContain('/en/medicines/human/EPAR/page-2/');
		expect(paths.some((path) => path.startsWith('/en/internal/'))).toBe(false);
		expect(emaRequests.length).toBeGreaterThanOrEqual(10);
		for (const request of emaRequests) {
			expect(request.headers['via']).toContain('tinyproxy');
			expect(request.headers['user-agent']).toMatch(new RegExp(`^${USER_AGENT_PREFIX}`));
		}
	});

	it('requests robots.txt, skips the disallowed path, and reaches the site only through tinyproxy', () => {
		const crawled = requestLog.filter((request) => request.headers['user-agent']?.startsWith(USER_AGENT_PREFIX));
		const paths = crawled.map((request) => request.path);
		expect(paths).toContain('/robots.txt');
		expect(paths).toContain('/poskytovatele/strana-2/');
		expect(paths.some((path) => path.startsWith('/interni/'))).toBe(false);
		expect(crawled.length).toBeGreaterThanOrEqual(10);
		for (const request of crawled) {
			expect(request.headers['via']).toContain('tinyproxy');
		}
	});
});

describe('Actor process lifecycle', () => {
	let fixture: FixtureServer;
	let upstream: TestUpstream;

	beforeAll(async () => {
		fixture = await startFixtureServer();
		upstream = await startTestUpstream('lifecycle');
	});

	afterAll(async () => {
		await upstream?.close();
		await fixture?.close();
	});

	it('exits 1 on a failed start, with a fixed message and no credentials in the output', async () => {
		const result = await runActor({
			input: { startUrl: `${fixture.origin}/poskytovatele/`, allowFastHostRates: true, hostRates: '127.0.0.1=20/s' },
			env: { APIFY_PROXY_PASSWORD: 'hunter2-secret' },
		});
		try {
			expectExit(result, 1);
			expect(result.output).toContain('Actor failed');
			expect(result.output).not.toContain('hunter2');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('exits 1 on invalid input without starting the rotator', async () => {
		const result = await runActor({
			input: { startUrl: 'file:///etc/passwd' },
			env: { ROTATOR_UPSTREAMS: upstream.url },
		});
		try {
			expectExit(result, 1);
			expect(result.output).not.toContain('Rotator started');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('takes the Apify in-platform proxy variables as its upstream and keeps the password out of the output', async () => {
		const { port } = new URL(upstream.url);
		const result = await runActor({
			input: { startUrl: `${fixture.origin}/poskytovatele/`, allowFastHostRates: true, hostRates: '127.0.0.1=20/s' },
			env: {
				APIFY_PROXY_HOSTNAME: '127.0.0.1',
				APIFY_PROXY_PORT: port,
				APIFY_PROXY_PASSWORD: 'platform-secret-value',
				ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			},
		});
		try {
			expectExit(result, 0);
			expect(datasetItems(result.storageDir)).toHaveLength(5);
			expect(upstream.proxyAuthorizations.length).toBeGreaterThan(0);
			const expected = `Basic ${Buffer.from('auto:platform-secret-value').toString('base64')}`;
			expect(upstream.proxyAuthorizations.every((header) => header === expected)).toBe(true);
			expect(result.output).not.toContain('platform-secret-value');
			expect(result.output).not.toContain(Buffer.from('auto:platform-secret-value').toString('base64'));
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('crawls NRPZS and EMA in one run, each under its own host name and rate', async () => {
		const { port } = new URL(fixture.origin);
		const result = await runActor({
			input: {
				startUrl: `${fixture.origin}/poskytovatele/`,
				emaStartUrl: `http://localhost:${port}/en/medicines/human/EPAR/`,
				allowFastHostRates: true,
				hostRates: '127.0.0.1=20/s,localhost=20/s',
			},
			env: { ROTATOR_UPSTREAMS: upstream.url, ROTATOR_ALLOW_PRIVATE_TARGETS: 'true' },
		});
		try {
			expectExit(result, 0);
			expect(datasetItems(result.storageDir)).toHaveLength(5);
			expect(medicineItems(result.storageDir)).toHaveLength(5);
			expect(readOutput(result.storageDir)).toMatchObject({ recordsPushed: 5, ema: { recordsPushed: 5 } });
			expect(result.output).toContain('NRPZS: Finished');
			expect(result.output).toContain('EMA: Finished');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 60_000);

	it('delivers the records of both Sources, then tells ingest the crawl finished (the accuracy evaluation trigger)', async () => {
		const ingest = await startIngest();
		const { port } = new URL(fixture.origin);
		const result = await runActor({
			input: {
				startUrl: `${fixture.origin}/poskytovatele/`,
				emaStartUrl: `http://localhost:${port}/en/medicines/human/EPAR/`,
				allowFastHostRates: true,
				hostRates: '127.0.0.1=20/s,localhost=20/s',
			},
			env: {
				ROTATOR_UPSTREAMS: upstream.url,
				ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
				INGEST_URL: ingest.url,
				INGEST_TOKEN: 'secret-token-0123456789',
			},
		});
		try {
			expectExit(result, 0);
			expect(ingest.calls.map((call) => call.path)).toEqual(['/ingest', '/ingest/medicines', '/ingest/finished']);
			const finished = ingest.calls.at(-1);
			expect(finished?.authorization).toBe('Bearer secret-token-0123456789');
			expect(finished?.body).toMatchObject({ providers_sent: 5, medicines_sent: 5 });
			expect(String(finished?.body['crawl_id'])).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
			expect(finished?.body['crawled_at']).toBe(ingest.calls[0]?.body['crawled_at']);
			expect(readOutput(result.storageDir)).toMatchObject({
				ingest: { crawlId: finished?.body['crawl_id'], recordsDelivered: 10, crawlFinished: true },
			});
			expect(result.output).toContain(`Crawl id ${String(finished?.body['crawl_id'])}`);
			expect(result.output).not.toContain('secret-token-0123456789');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
			await new Promise((done) => ingest.server.close(done));
		}
	}, 60_000);

	it('still exits 0 when ingest refuses the end-of-crawl notice, and says so in OUTPUT', async () => {
		const ingest = await startIngest(400);
		const result = await runActor({
			input: { startUrl: `${fixture.origin}/poskytovatele/`, allowFastHostRates: true, hostRates: '127.0.0.1=20/s' },
			env: {
				ROTATOR_UPSTREAMS: upstream.url,
				ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
				INGEST_URL: ingest.url,
				INGEST_TOKEN: 'secret-token-0123456789',
			},
		});
		try {
			expectExit(result, 0);
			expect(readOutput(result.storageDir)).toMatchObject({ ingest: { recordsDelivered: 5, crawlFinished: false } });
			expect(result.output).toContain('was not told the crawl finished');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
			await new Promise((done) => ingest.server.close(done));
		}
	}, 60_000);

	it('rejects an emaStartUrl whose host has no rate before the rotator starts', async () => {
		const result = await runActor({
			input: {
				startUrl: `${fixture.origin}/poskytovatele/`,
				emaStartUrl: 'https://www.ema.europa.eu/',
				allowFastHostRates: true,
				hostRates: '127.0.0.1=20/s',
			},
			env: { ROTATOR_UPSTREAMS: upstream.url },
		});
		try {
			expectExit(result, 1);
			expect(result.output).toContain('Invalid Actor input');
			expect(result.output).toContain('hostRates');
			expect(result.output).not.toContain('Rotator started');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 30_000);

	it.each([0, 25, 100, 300, 600])(
		'ends in a defined state on SIGTERM %i ms after spawn, and never hangs',
		async (killAfterMs) => {
			const started = performance.now();
			const result = await runActor({
				input: { startUrl: `${fixture.origin}/poskytovatele/`, hostRates: '127.0.0.1=1/s' },
				env: { ROTATOR_UPSTREAMS: upstream.url, ROTATOR_ALLOW_PRIVATE_TARGETS: 'true' },
				killAfterMs,
			});
			try {
				expect(performance.now() - started).toBeLessThan(15_000);
				// Until Node has run the first line of main.js no handler exists, so the OS default (killed by SIGTERM) is
				// the one documented alternative, and only for the earliest signals.
				const killedBeforeStart = result.exitCode === null && result.endedBySignal === 'SIGTERM' && killAfterMs <= 100;
				const output = readOutput(result.storageDir);
				const drained = result.exitCode === 0 && output !== undefined && output['requestsFailed'] === 0;
				expect({ drained, killedBeforeStart, exitCode: result.exitCode, signal: result.endedBySignal }).toSatisfy(
					(state: { drained: boolean; killedBeforeStart: boolean }) => state.drained || state.killedBeforeStart,
				);
			} finally {
				rmSync(result.storageDir, { recursive: true, force: true });
			}
		},
		30_000,
	);

	it('exits 1 with a failed status when every request fails', async () => {
		const result = await runActor({
			input: { startUrl: `${fixture.origin}/poskytovatele/`, allowFastHostRates: true, hostRates: '127.0.0.1=20/s' },
			// Nothing listens on port 9 (discard): the robots.txt fetch fails with a 5xx, which means "disallow everything".
			env: {
				APIFY_PROXY_HOSTNAME: '127.0.0.1',
				APIFY_PROXY_PORT: '9',
				APIFY_PROXY_PASSWORD: 'unused-secret',
				ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			},
		});
		try {
			expectExit(result, 1);
			const output = JSON.parse(
				readFileSync(join(result.storageDir, 'key_value_stores', 'default', 'OUTPUT'), 'utf8'),
			) as Record<string, number>;
			expect(output).toMatchObject({ recordsPushed: 0, requestsSucceeded: 0 });
			expect(result.output).toContain('Failed:');
			expect(result.output).not.toContain('unused-secret');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 60_000);

	it('rejects an invalid hostRates as an input error before the rotator starts', async () => {
		const result = await runActor({
			input: { startUrl: `${fixture.origin}/poskytovatele/`, hostRates: 'not-a-rate' },
			env: { ROTATOR_UPSTREAMS: upstream.url },
		});
		try {
			expectExit(result, 1);
			expect(result.output).toContain('Invalid Actor input');
			expect(result.output).not.toContain('Rotator started');
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 30_000);

	it('drains and exits 0 on SIGTERM in the middle of a crawl', async () => {
		const started = performance.now();
		const result = await runActor({
			input: { startUrl: `${fixture.origin}/poskytovatele/`, hostRates: '127.0.0.1=1/s' },
			env: { ROTATOR_UPSTREAMS: upstream.url, ROTATOR_ALLOW_PRIVATE_TARGETS: 'true' },
			killAfterMs: 2_500,
		});
		try {
			expectExit(result, 0);
			// A full crawl at 1 request per second takes about 9 s; a drained one ends soon after the signal.
			expect(performance.now() - started).toBeLessThan(8_000);
			expect(datasetItems(result.storageDir).length).toBeLessThan(5);
		} finally {
			rmSync(result.storageDir, { recursive: true, force: true });
		}
	}, 30_000);
});
