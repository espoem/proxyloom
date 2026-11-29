import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../fixtures/server.js';
import { startTestUpstream, type TestUpstream } from '../fixtures/upstream-proxy.js';

function viaProxy(proxyUrl: string, targetUrl: string): Promise<number> {
	const proxy = new URL(proxyUrl);
	return new Promise((resolve, reject) => {
		request(
			{ host: proxy.hostname, port: proxy.port, path: targetUrl, headers: { host: new URL(targetUrl).host } },
			(response) => {
				response.resume();
				resolve(response.statusCode ?? 0);
			},
		)
			.on('error', reject)
			.end();
	});
}

describe('test upstream proxy', () => {
	let upstream: TestUpstream;
	let fixture: FixtureServer;

	beforeAll(async () => {
		upstream = await startTestUpstream('guard');
		fixture = await startFixtureServer();
	});

	afterAll(async () => {
		await upstream.close();
		await fixture.close();
	});

	it('relays a loopback target', async () => {
		expect(await viaProxy(upstream.url, `${fixture.origin}/robots.txt`)).toBe(200);
		expect(upstream.relayed).toEqual(['/robots.txt']);
	});

	it.each([
		['a public host', 'http://example.test/'],
		['a link-local metadata address', 'http://169.254.169.254/latest/meta-data/'],
		['a private address', 'http://10.0.0.1/'],
		['a loopback look-alike host', 'http://127.0.0.1.example.test/'],
		['a userinfo bypass', 'http://127.0.0.1@example.test/'],
		['a non-http scheme', 'ftp://127.0.0.1/'],
	])('refuses %s with 403 and relays nothing', async (_name, target) => {
		const before = upstream.relayed.length;
		expect(await viaProxy(upstream.url, target)).toBe(403);
		expect(upstream.relayed.length).toBe(before);
	});
});
