import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';
import { crawlSource, type SourceAdapter } from './crawler.js';
import { startRotator, type RunningRotator } from './rotator-runtime.js';

interface Site {
	readonly server: Server;
	readonly port: number;
	readonly paths: string[];
}

async function startSite(html: (self: Site) => string): Promise<Site> {
	const paths: string[] = [];
	let site: Site | undefined;
	const server = createServer((req, res) => {
		paths.push(req.url ?? '');
		const body = req.url === '/list' && site ? html(site) : '<html><body>page</body></html>';
		res.writeHead(200, { 'content-type': 'text/html' }).end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	site = { server, port: typeof address === 'object' && address ? address.port : 0, paths };
	return site;
}

const SOURCE: SourceAdapter = {
	name: 'origin test',
	contract: 'none',
	detailLinkSelector: 'a.detail',
	listLinkSelector: 'a.list',
	requiredFields: [],
	optionalFields: [],
	extract: () => ({}),
};

describe('the crawler follows links of the start origin only', () => {
	let main: Site;
	let otherPort: Site;
	let upstream: TestUpstream;
	let rotator: RunningRotator;
	let storageDir: string;

	beforeAll(async () => {
		storageDir = mkdtempSync(join(tmpdir(), 'actor-origin-'));
		process.env['CRAWLEE_STORAGE_DIR'] = storageDir;
		otherPort = await startSite(() => '');
		main = await startSite(
			(self) => `<html><body>
				<a class="detail" href="/same-origin-detail">same origin</a>
				<a class="detail" href="http://127.0.0.1:${otherPort.port}/other-port-detail">other port</a>
				<a class="list" href="http://127.0.0.1:${otherPort.port}/other-port-list">other port list</a>
				<a class="detail" href="http://localhost:${self.port}/other-host-detail">other host name</a>
				<a class="detail" href="https://127.0.0.1:${self.port}/other-scheme-detail">other scheme</a>
			</body></html>`,
		);
		upstream = await startTestUpstream('upstream-a');
		rotator = await startRotator({
			ROTATOR_UPSTREAMS: upstream.url,
			ROTATOR_ALLOW_PRIVATE_TARGETS: 'true',
			ROTATOR_RATE: '127.0.0.1=100/s,localhost=100/s',
		});
		await crawlSource(SOURCE, {
			startUrl: `http://127.0.0.1:${main.port}/list`,
			proxyUrl: rotator.url,
			maxRecords: 10,
			validate: (record) => ({ valid: true, record }),
			sink: { push: () => Promise.resolve() },
			logger: { info() {}, warning() {} },
			userAgent: 'proxyloom-actor-test/0.0',
		});
	}, 60_000);

	afterAll(async () => {
		await rotator?.close();
		await upstream?.close();
		for (const site of [main, otherPort]) {
			site?.server.closeAllConnections();
			site?.server.close();
		}
		rmSync(storageDir, { recursive: true, force: true });
	});

	it('fetches the same-origin detail page', () => {
		expect(main.paths).toContain('/same-origin-detail');
	});

	it('never requests another port of the same host, another host name or another scheme', () => {
		expect(otherPort.paths.filter((path) => !path.startsWith('/robots.txt'))).toEqual([]);
		expect(main.paths).not.toContain('/other-host-detail');
		expect(main.paths).not.toContain('/other-scheme-detail');
	});
});
