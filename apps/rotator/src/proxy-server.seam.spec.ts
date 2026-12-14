import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { ProxyAgent, request } from 'undici';
import { createRotatorProxyServer, type RotatorProxyServer } from './proxy-server.js';
import { InMemoryRateLimitStore } from './rate-limit/memory-store.js';

class TestMetricReader extends MetricReader {
	protected override async onForceFlush(): Promise<void> {}
	protected override async onShutdown(): Promise<void> {}
}

interface LocalUpstreamProxy {
	readonly name: string;
	readonly url: string;
	hits: number;
	connectHits: number;
	failing: boolean;
	close(): Promise<void>;
}

async function startLocalUpstreamProxy(name: string): Promise<LocalUpstreamProxy> {
	const state = {
		hits: 0,
		connectHits: 0,
		failing: false,
	};

	const server = http.createServer((req, res) => {
		state.hits += 1;
		if (state.failing) {
			req.socket.destroy();
			return;
		}
		if (!req.url) {
			res.writeHead(400).end('missing url');
			return;
		}
		const targetUrl = new URL(req.url);
		const upstreamReq = http.request(
			{
				hostname: targetUrl.hostname,
				port: targetUrl.port,
				path: `${targetUrl.pathname}${targetUrl.search}`,
				method: req.method,
				headers: {
					...req.headers,
					'x-via-upstream': name,
				},
			},
			(upstreamRes) => {
				res.writeHead(upstreamRes.statusCode ?? 502, {
					...upstreamRes.headers,
					'x-proxied-by': name,
				});
				upstreamRes.pipe(res);
			},
		);
		upstreamReq.on('error', () => {
			if (!res.headersSent) {
				res.writeHead(502);
			}
			res.end('upstream proxy error');
		});
		req.pipe(upstreamReq);
	});

	server.on('connect', (req, clientSocket, head) => {
		state.connectHits += 1;
		if (state.failing || !req.url) {
			clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
			clientSocket.destroy();
			return;
		}
		const [host, portStr] = req.url.split(':');
		const targetSocket = net.connect(Number(portStr || 443), host || '127.0.0.1', () => {
			clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			if (head.length > 0) {
				targetSocket.write(head);
			}
			targetSocket.pipe(clientSocket);
			clientSocket.pipe(targetSocket);
		});
		targetSocket.on('error', () => clientSocket.destroy());
		clientSocket.on('error', () => targetSocket.destroy());
	});

	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;

	return {
		name,
		url: `http://127.0.0.1:${port}`,
		get hits() {
			return state.hits;
		},
		set hits(value: number) {
			state.hits = value;
		},
		get connectHits() {
			return state.connectHits;
		},
		set connectHits(value: number) {
			state.connectHits = value;
		},
		get failing() {
			return state.failing;
		},
		set failing(value: boolean) {
			state.failing = value;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function startTargetServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; host: string; port: number; close(): Promise<void> }> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		host: `127.0.0.1:${port}`,
		port,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

describe('Rotator forward proxy seam', () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			if (fn) {
				await fn();
			}
		}
	});

	async function startRotator(
		options: Parameters<typeof createRotatorProxyServer>[0],
	): Promise<{ rotator: RotatorProxyServer; client: ProxyAgent }> {
		const rotator = createRotatorProxyServer({
			allowPrivateTargets: true,
			logger: { warn: () => {} },
			...options,
		});
		await rotator.listen();
		const client = new ProxyAgent(rotator.url);
		cleanups.push(async () => {
			await client.close();
			await rotator.close();
		});
		return { rotator, client };
	}

	it('rotates HTTP requests across healthy local upstream proxies and records OTel metrics', async () => {
		const u1 = await startLocalUpstreamProxy('upstream-1');
		const u2 = await startLocalUpstreamProxy('upstream-2');
		cleanups.push(
			() => u1.close(),
			() => u2.close(),
		);

		const seenUpstreams: string[] = [];
		const target = await startTargetServer((req, res) => {
			seenUpstreams.push(String(req.headers['x-via-upstream'] ?? 'direct'));
			res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
		});
		cleanups.push(() => target.close());

		const reader = new TestMetricReader();
		const provider = new MeterProvider({ readers: [reader] });
		cleanups.push(() => provider.shutdown());

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [u1.url, u2.url],
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
			meter: provider.getMeter('seam-test'),
		});

		for (let i = 0; i < 4; i += 1) {
			const response = await request(`${target.url}/page-${i}`, { dispatcher: client });
			expect(response.statusCode).toBe(200);
			expect(await response.body.text()).toBe('ok');
		}

		expect(seenUpstreams).toEqual(['upstream-1', 'upstream-2', 'upstream-1', 'upstream-2']);
		expect(u1.hits).toBe(2);
		expect(u2.hits).toBe(2);

		const collected = await reader.collect();
		const metrics = collected.resourceMetrics.scopeMetrics[0]?.metrics ?? [];
		const byName = new Map(metrics.map((m) => [m.descriptor.name, m]));
		const rotationSum = (byName.get('rotator.upstream.rotations')?.dataPoints ?? []).reduce(
			(acc, dp) => acc + Number(dp.value),
			0,
		);
		expect(rotationSum).toBe(3);
	});

	it('enforces per-host GCRA spacing across N requests', async () => {
		const u1 = await startLocalUpstreamProxy('upstream-1');
		cleanups.push(() => u1.close());

		const arrivalTimes: number[] = [];
		const target = await startTargetServer((_req, res) => {
			arrivalTimes.push(Date.now());
			res.writeHead(200).end('ok');
		});
		cleanups.push(() => target.close());

		// 10 req/s (emission interval = 100ms), burst = 1 -> 4 requests must span at least ~300ms.
		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [u1.url],
			hostRates: new Map([[target.host, { rate: 10, periodMs: 1_000, burst: 1 }]]),
			rateLimitMode: 'wait',
		});

		const startedAt = Date.now();
		const responses = await Promise.all(
			Array.from({ length: 4 }, (_, i) => request(`${target.url}/item-${i}`, { dispatcher: client })),
		);
		const elapsedMs = Date.now() - startedAt;

		for (const response of responses) {
			expect(response.statusCode).toBe(200);
			await response.body.dump();
		}

		// 3 emission intervals of 100ms = 300ms (allow 25ms timer jitter tolerance).
		expect(elapsedMs).toBeGreaterThanOrEqual(275);
		expect(arrivalTimes).toHaveLength(4);
	});

	it('backs off on 429 with Retry-After: 1 and pauses only that host', async () => {
		const u1 = await startLocalUpstreamProxy('upstream-1');
		cleanups.push(() => u1.close());

		let primaryHits = 0;
		const primaryTarget = await startTargetServer((_req, res) => {
			primaryHits += 1;
			if (primaryHits === 1) {
				res.writeHead(429, { 'retry-after': '1' }).end('slow down');
				return;
			}
			res.writeHead(200).end('recovered');
		});
		const otherTarget = await startTargetServer((_req, res) => {
			res.writeHead(200).end('other-ok');
		});
		cleanups.push(
			() => primaryTarget.close(),
			() => otherTarget.close(),
		);

		let nowMs = 1_000_000;
		const fakeClock = { now: () => nowMs };
		const sleeps: number[] = [];
		let releaseSleep: (() => void) | undefined;
		let notifySleeping: (() => void) | undefined;
		const sleeping = new Promise<void>((resolve) => {
			notifySleeping = resolve;
		});
		const fakeSleep = async (ms: number): Promise<void> => {
			sleeps.push(ms);
			notifySleeping?.();
			await new Promise<void>((resolve) => {
				releaseSleep = resolve;
			});
			nowMs += ms;
		};

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [u1.url],
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
			backoff: { baseDelayMs: 50, maxDelayMs: 5_000, maxAttempts: 2 },
			clock: fakeClock,
			sleep: fakeSleep,
		});

		const primaryPromise = request(`${primaryTarget.url}/limited`, { dispatcher: client });

		// Wait deterministically until the first 429 has triggered the per-host pause on primaryTarget.
		await sleeping;
		expect(sleeps).toEqual([1_000]);

		// Requests to a different host are NOT paused while primaryTarget is waiting.
		// The rate budget is per host across ports, so a different host name is needed for the unpaused request.
		const otherRes = await request(`http://localhost:${otherTarget.port}/fast`, { dispatcher: client });
		expect(otherRes.statusCode).toBe(200);
		expect(await otherRes.body.text()).toBe('other-ok');
		expect(sleeps).toEqual([1_000]);

		// Release the virtual Retry-After: 1 sleep so the retry completes immediately.
		releaseSleep?.();

		const primaryRes = await primaryPromise;
		expect(primaryRes.statusCode).toBe(200);
		expect(await primaryRes.body.text()).toBe('recovered');
		expect(primaryHits).toBe(2);
		expect(nowMs).toBeGreaterThanOrEqual(1_001_000);
	});

	it('takes a failing upstream out of rotation via circuit breaker and probes it after cooldown', async () => {
		const u1 = await startLocalUpstreamProxy('upstream-1');
		const u2 = await startLocalUpstreamProxy('upstream-2');
		cleanups.push(
			() => u1.close(),
			() => u2.close(),
		);

		const seenUpstreams: string[] = [];
		const target = await startTargetServer((req, res) => {
			seenUpstreams.push(String(req.headers['x-via-upstream'] ?? 'direct'));
			res.writeHead(200).end('ok');
		});
		cleanups.push(() => target.close());

		let nowMs = 1_000_000;
		const fakeClock = { now: () => nowMs };

		const { rotator, client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [u1.url, u2.url],
			defaultRate: { rate: 100, periodMs: 1_000, burst: 20 },
			clock: fakeClock,
			rateLimitStore: new InMemoryRateLimitStore(),
			breaker: { failureThreshold: 1, cooldownMs: 5_000 },
		});

		// Make u1 fail; the first request fails over to u2 and opens u1's circuit breaker.
		u1.failing = true;
		const r1 = await request(`${target.url}/a`, { dispatcher: client });
		expect(r1.statusCode).toBe(200);
		await r1.body.dump();

		const u1HitsAfterTrip = u1.hits;
		expect(rotator.pool.getSnapshots().find((s) => s.id === u1.url)?.state).toBe('open');

		// Subsequent requests bypass u1 completely while open.
		const r2 = await request(`${target.url}/b`, { dispatcher: client });
		const r3 = await request(`${target.url}/c`, { dispatcher: client });
		expect(r2.statusCode).toBe(200);
		expect(r3.statusCode).toBe(200);
		await r2.body.dump();
		await r3.body.dump();
		expect(u1.hits).toBe(u1HitsAfterTrip);

		// Restore u1 and advance the injected clock past cooldown -> u1 is probed and returns to closed.
		u1.failing = false;
		nowMs += 5_000;

		const r4 = await request(`${target.url}/d`, { dispatcher: client });
		expect(r4.statusCode).toBe(200);
		await r4.body.dump();

		expect(u1.hits).toBeGreaterThan(u1HitsAfterTrip);
		expect(rotator.pool.getSnapshots().find((s) => s.id === u1.url)?.state).toBe('closed');
		expect(seenUpstreams.at(-1)).toBe('upstream-1');
	});

	it('tunnels CONNECT requests through an upstream proxy and supports direct mode when pool is empty', async () => {
		const u1 = await startLocalUpstreamProxy('upstream-1');
		cleanups.push(() => u1.close());

		const echoServer = net.createServer((socket) => {
			socket.once('data', (chunk) => {
				socket.end(`echo:${chunk.toString('utf8')}`);
			});
		});
		await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
		const echoPort = (echoServer.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((resolve) => echoServer.close(() => resolve())));

		const { rotator } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [u1.url],
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
		});

		const tunnelReply = await new Promise<string>((resolve, reject) => {
			const connectReq = http.request({
				hostname: '127.0.0.1',
				port: rotator.port,
				method: 'CONNECT',
				path: `127.0.0.1:${echoPort}`,
			});
			connectReq.on('connect', (res, socket) => {
				if (res.statusCode !== 200) {
					reject(new Error(`Unexpected CONNECT status ${res.statusCode}`));
					return;
				}
				const chunks: Buffer[] = [];
				socket.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
				socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
				socket.on('error', reject);
				socket.write('hello-tunnel');
			});
			connectReq.on('error', reject);
			connectReq.end();
		});

		expect(tunnelReply).toBe('echo:hello-tunnel');
		expect(u1.connectHits).toBe(1);

		// Empty pool with allowDirectWhenEmpty=true forwards directly.
		const target = await startTargetServer((_req, res) => {
			res.writeHead(200).end('direct-ok');
		});
		cleanups.push(() => target.close());

		const { client: directClient } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [],
			allowDirectWhenEmpty: true,
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
		});

		const directRes = await request(`${target.url}/direct`, { dispatcher: directClient });
		expect(directRes.statusCode).toBe(200);
		expect(await directRes.body.text()).toBe('direct-ok');
	});

	it('rejects excess traffic with 429 in reject mode, retries 503 with jitter, and redacts secrets on /healthz', async () => {
		const u1 = await startLocalUpstreamProxy('upstream-1');
		cleanups.push(() => u1.close());

		let hits = 0;
		const target = await startTargetServer((_req, res) => {
			hits += 1;
			if (hits === 1) {
				res.writeHead(503).end('busy');
				return;
			}
			res.writeHead(200).end('ok-after-503');
		});
		cleanups.push(() => target.close());

		const credentialedUrl = u1.url.replace('http://', 'http://auto:secret-token@');
		const reader = new TestMetricReader();
		const provider = new MeterProvider({ readers: [reader] });
		cleanups.push(() => provider.shutdown());

		const { rotator, client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [credentialedUrl],
			defaultRate: { rate: 1, periodMs: 60_000, burst: 2 },
			rateLimitMode: 'reject',
			backoff: { baseDelayMs: 20, maxDelayMs: 100, maxAttempts: 2 },
			random: () => 0.5,
			meter: provider.getMeter('seam-reject-test'),
		});

		// /healthz returns sanitized upstream state with zero credentials.
		const healthRes = await request(`${rotator.url}/healthz`);
		expect(healthRes.statusCode).toBe(200);
		const healthBody = await healthRes.body.text();
		expect(healthBody).toContain(u1.url);
		expect(healthBody).not.toContain('secret-token');

		// First request hits 503 (without Retry-After), backs off with jitter, retries and succeeds (consumes 2 burst slots).
		const res1 = await request(`${target.url}/retry-503`, { dispatcher: client });
		expect(res1.statusCode).toBe(200);
		expect(await res1.body.text()).toBe('ok-after-503');
		expect(hits).toBe(2);

		// Burst is exhausted (2/2), so reject mode immediately responds 429 with Retry-After and increments rotator.throttled.
		const res2 = await request(`${target.url}/throttled`, { dispatcher: client });
		expect(res2.statusCode).toBe(429);
		expect(res2.headers['retry-after']).toBeDefined();
		await res2.body.dump();

		const collected = await reader.collect();
		const metrics = collected.resourceMetrics.scopeMetrics[0]?.metrics ?? [];
		const throttled = metrics.find((m) => m.descriptor.name === 'rotator.throttled');
		expect(throttled?.dataPoints).toEqual([
			expect.objectContaining({
				value: 1,
				attributes: {
					'server.address': '127.0.0.1',
					'server.port': target.port,
					'rotator.throttle.reason': 'rate_limit',
				},
			}),
		]);
	});
});
