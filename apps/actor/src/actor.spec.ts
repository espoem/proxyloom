import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { runActor } from './actor.js';

interface ReceivedIngest {
	readonly path: string;
	readonly body: Record<string, unknown>;
}

function startMockIngest(token: string): Promise<{ url: string; received: ReceivedIngest[]; close(): Promise<void> }> {
	const received: ReceivedIngest[] = [];
	const server: Server = createServer((req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401).end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			received.push({
				path: req.url ?? '',
				body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
			});
			res.writeHead(200, { 'content-type': 'application/json' }).end('{"accepted":true}');
		});
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			const port = typeof address === 'object' && address ? address.port : 0;
			resolve({
				url: `http://127.0.0.1:${port}`,
				received,
				close: () => new Promise((done) => server.close(() => done())),
			});
		});
	});
}

describe('runActor with @espoem/nrpzs-scraper and @espoem/ema-epar-scraper', () => {
	let fixture: FixtureServer;
	let upstream: TestUpstream;
	let ingest: Awaited<ReturnType<typeof startMockIngest>>;
	const token = 'test-ingest-token-123456';

	beforeAll(async () => {
		fixture = await startFixtureServer();
		upstream = await startTestUpstream('actor-spec');
		ingest = await startMockIngest(token);
	});

	afterAll(async () => {
		await ingest.close();
		await upstream.close();
		await fixture.close();
		process.exitCode = undefined;
	});

	it('crawls NRPZS through the internal rotator and delivers valid records to ingest', async () => {
		const work = mkdtempSync(join(tmpdir(), 'proxyloom-actor-spec-'));
		const inputFile = join(work, 'INPUT.json');
		const outputFile = join(work, 'OUTPUT');
		try {
			writeFileSync(
				inputFile,
				JSON.stringify({
					startUrl: `${fixture.origin}/poskytovatele/`,
					hostRates: '127.0.0.1=20/s',
					allowFastHostRates: true,
					maxRecords: 20,
				}),
			);
			const abort = new AbortController();
			const exitCode = await runActor(abort.signal, {
				ACTOR_INPUT_FILE: inputFile,
				ACTOR_OUTPUT_FILE: outputFile,
				ROTATOR_UPSTREAMS: upstream.url,
				ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
				INGEST_URL: ingest.url,
				INGEST_TOKEN: token,
			});
			expect(exitCode).toBe(0);
			const output = JSON.parse(readFileSync(outputFile, 'utf8')) as {
				recordsPushed: number;
				recordsInvalid: number;
				ingest: { recordsDelivered: number; crawlFinished: boolean };
			};
			expect(output.recordsPushed).toBe(5);
			expect(output.recordsInvalid).toBe(2);
			expect(output.ingest.recordsDelivered).toBe(5);
			expect(output.ingest.crawlFinished).toBe(true);
			expect(ingest.received.some((req) => req.path === '/ingest')).toBe(true);
			expect(ingest.received.some((req) => req.path === '/ingest/finished')).toBe(true);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});
});
