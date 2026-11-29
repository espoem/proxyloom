import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { ProxyAgent, request } from 'undici';
import type { RotatorLogger } from './logger.js';
import { createRotatorProxyServer, type RotatorProxyServer } from './proxy-server.js';
import { InMemoryRateLimitStore } from './rate-limit/memory-store.js';
import type { RateLimitDecision, RateLimitPolicy, RateLimitStore } from './rate-limit/store.js';

class TestMetricReader extends MetricReader {
	protected override async onForceFlush(): Promise<void> {}
	protected override async onShutdown(): Promise<void> {}
}

function sendRawConnect(
	port: number,
	authority: string,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, '127.0.0.1', () => {
			socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
		});
		const chunks: Buffer[] = [];
		socket.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		socket.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			const sep = raw.indexOf('\r\n\r\n');
			const head = sep === -1 ? raw : raw.slice(0, sep);
			const body = sep === -1 ? '' : raw.slice(sep + 4);
			const lines = head.split('\r\n');
			const statusMatch = /^HTTP\/1\.\d\s+(\d+)/.exec(lines[0] ?? '');
			const headers: Record<string, string> = {};
			for (const line of lines.slice(1)) {
				const colon = line.indexOf(':');
				if (colon !== -1) {
					headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
				}
			}
			resolve({ statusCode: Number(statusMatch?.[1] ?? 0), headers, body });
		});
		socket.on('error', reject);
	});
}

async function getUnusedPort(): Promise<number> {
	const srv = net.createServer();
	await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
	const { port } = srv.address() as AddressInfo;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

describe('Rotator proxy server review defect regressions', () => {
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
		const rotator = createRotatorProxyServer(options);
		await rotator.listen();
		const client = new ProxyAgent(rotator.url);
		cleanups.push(async () => {
			await client.close();
			await rotator.close();
		});
		return { rotator, client };
	}

	it('finding 1: handles client ECONNRESET while CONNECT waits on rate limit or upstream handshake without crashing', async () => {
		// Upstream proxy that accepts CONNECT and intentionally stalls on the 2nd handshake to test abort/destroy.
		let upstreamSocketClosed = false;
		let connectCount = 0;
		const heldSockets: net.Socket[] = [];
		const hangingUpstream = http.createServer();
		hangingUpstream.on('connect', (_req, socket) => {
			connectCount += 1;
			if (connectCount === 1) {
				socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				socket.end();
				return;
			}
			heldSockets.push(socket as net.Socket);
			socket.on('error', () => {});
			socket.once('end', () => {
				upstreamSocketClosed = true;
				socket.destroy();
			});
			socket.once('close', () => {
				upstreamSocketClosed = true;
			});
			socket.resume();
			// Hold open until rotator aborts it.
		});
		await new Promise<void>((resolve) => hangingUpstream.listen(0, '127.0.0.1', resolve));
		const upstreamPort = (hangingUpstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					for (const s of heldSockets) {
						s.destroy();
					}
					hangingUpstream.closeAllConnections();
					hangingUpstream.close(() => resolve());
				}),
		);

		const { rotator } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [`http://127.0.0.1:${upstreamPort}`],
			allowPrivateTargets: true,
			defaultRate: { rate: 1, periodMs: 2_000, burst: 1 },
			rateLimitMode: 'wait',
			maxWaitMs: 5_000,
			logger: { warn: () => {} },
		});

		// Consume the single burst slot so the second CONNECT must wait on GCRA.
		const first = await sendRawConnect(rotator.port, '127.0.0.1:443');
		expect(first.statusCode).toBe(200);

		// Real TCP client sends CONNECT while throttled, then resets the socket (RST / ECONNRESET).
		await new Promise<void>((resolve, reject) => {
			const tcpClient = net.connect(rotator.port, '127.0.0.1', () => {
				tcpClient.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n');
				setTimeout(() => {
					tcpClient.resetAndDestroy();
					resolve();
				}, 50);
			});
			tcpClient.on('error', reject);
		});

		await new Promise((resolve) => setTimeout(resolve, 100));

		// Also reset a client mid-upstream-handshake on a separate host (no rate wait) and ensure upstream socket closes.
		await new Promise<void>((resolve, reject) => {
			const tcpClient = net.connect(rotator.port, '127.0.0.1', () => {
				tcpClient.write('CONNECT 127.0.0.2:8443 HTTP/1.1\r\nHost: 127.0.0.2:8443\r\n\r\n');
				setTimeout(() => {
					tcpClient.resetAndDestroy();
					resolve();
				}, 80);
			});
			tcpClient.on('error', reject);
		});

		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(connectCount).toBe(2);
		expect(upstreamSocketClosed).toBe(true);

		// Rotator must remain healthy and serve /healthz.
		const health = await request(`${rotator.url}/healthz`);
		expect(health.statusCode).toBe(200);
		await health.body.dump();
	});

	it('finding 2: re-brackets IPv6 CONNECT targets in request-target and Host header to upstream', async () => {
		const echoServer = net.createServer((socket) => {
			socket.once('data', (chunk) => {
				socket.end(`echo:${chunk.toString('utf8')}`);
			});
		});
		await new Promise<void>((resolve) => echoServer.listen(0, '::1', resolve));
		const echoPort = (echoServer.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((resolve) => echoServer.close(() => resolve())));

		let capturedUrl: string | undefined;
		let capturedHostHeader: string | undefined;
		const upstream = http.createServer();
		upstream.on('connect', (req, clientSocket, head) => {
			capturedUrl = req.url;
			capturedHostHeader = req.headers.host;
			const match = /^\[([^\]]+)\]:(\d+)$/.exec(req.url ?? '');
			if (!match?.[1] || !match[2]) {
				clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
				clientSocket.destroy();
				return;
			}
			const targetSocket = net.connect({ host: match[1], port: Number(match[2]) }, () => {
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
		await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
		const upstreamPort = (upstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					upstream.closeAllConnections();
					upstream.close(() => resolve());
				}),
		);

		const { rotator } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [`http://127.0.0.1:${upstreamPort}`],
			allowPrivateTargets: true,
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
		});

		const reply = await new Promise<string>((resolve, reject) => {
			const connectReq = http.request({
				hostname: '127.0.0.1',
				port: rotator.port,
				method: 'CONNECT',
				path: `[::1]:${echoPort}`,
				headers: { host: `[::1]:${echoPort}` },
			});
			connectReq.on('connect', (res, socket) => {
				if (res.statusCode !== 200) {
					reject(new Error(`Unexpected status ${res.statusCode}`));
					return;
				}
				const chunks: Buffer[] = [];
				socket.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
				socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
				socket.on('error', reject);
				socket.write('ipv6-ok');
			});
			connectReq.on('error', reject);
			connectReq.end();
		});

		expect(capturedUrl).toBe(`[::1]:${echoPort}`);
		expect(capturedHostHeader).toBe(`[::1]:${echoPort}`);
		expect(reply).toBe('echo:ipv6-ok');
	});

	it('finding 3: consumes only one GCRA slot across upstream failover and skips slot check when already aborted', async () => {
		const deadPort1 = await getUnusedPort();
		const deadPort2 = await getUnusedPort();

		const target = http.createServer((_req, res) => {
			res.writeHead(200).end('healthy-ok');
		});
		await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
		const targetPort = (target.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));

		const healthyUpstream = http.createServer((req, res) => {
			const url = new URL(req.url ?? '');
			const out = http.request({ hostname: url.hostname, port: url.port, path: url.pathname }, (upRes) => {
				res.writeHead(upRes.statusCode ?? 502, upRes.headers);
				upRes.pipe(res);
			});
			out.end();
		});
		await new Promise<void>((resolve) => healthyUpstream.listen(0, '127.0.0.1', resolve));
		const healthyPort = (healthyUpstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					healthyUpstream.closeAllConnections();
					healthyUpstream.close(() => resolve());
				}),
		);

		const backingStore = new InMemoryRateLimitStore({ sweepIntervalMs: 0 });
		let checkCalls = 0;
		const spyStore: RateLimitStore = {
			checkAndConsume(key: string, policy: RateLimitPolicy, nowMs?: number): Promise<RateLimitDecision> {
				checkCalls += 1;
				return backingStore.checkAndConsume(key, policy, nowMs);
			},
			pause: (key, durationMs, nowMs) => backingStore.pause(key, durationMs, nowMs),
			close: () => backingStore.close(),
		};

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [`http://127.0.0.1:${deadPort1}`, `http://127.0.0.1:${deadPort2}`, `http://127.0.0.1:${healthyPort}`],
			allowPrivateTargets: true,
			defaultRate: { rate: 1, periodMs: 2_000, burst: 1 },
			rateLimitMode: 'wait',
			rateLimitStore: spyStore,
			logger: { warn: () => {} },
		});

		const startedAt = Date.now();
		const res = await request(`http://127.0.0.1:${targetPort}/failover`, { dispatcher: client });
		const elapsedMs = Date.now() - startedAt;

		expect(res.statusCode).toBe(200);
		expect(await res.body.text()).toBe('healthy-ok');
		expect(checkCalls).toBe(1);
		// Must not have slept 2s * 2 for dead upstreams.
		expect(elapsedMs).toBeLessThan(1_000);
	});

	it('finding 3b: does not consume a GCRA slot when request is already aborted before slot acquisition', async () => {
		const backingStore = new InMemoryRateLimitStore({ sweepIntervalMs: 0 });
		let checkCalls = 0;
		const spyStore: RateLimitStore = {
			checkAndConsume(key: string, policy: RateLimitPolicy, nowMs?: number): Promise<RateLimitDecision> {
				checkCalls += 1;
				return backingStore.checkAndConsume(key, policy, nowMs);
			},
			pause: (key, durationMs, nowMs) => backingStore.pause(key, durationMs, nowMs),
			close: () => backingStore.close(),
		};

		const { rotator } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [],
			allowDirectWhenEmpty: true,
			allowPrivateTargets: true,
			defaultRate: { rate: 1, periodMs: 5_000, burst: 1 },
			rateLimitMode: 'wait',
			rateLimitStore: spyStore,
			logger: { warn: () => {} },
		});

		// Send an HTTP POST whose client disconnects mid-body (so res 'close' aborts before acquireRateLimitSlot).
		await new Promise<void>((resolve, reject) => {
			const socket = net.connect(rotator.port, '127.0.0.1', () => {
				socket.write(
					'POST http://127.0.0.1:9999/aborted HTTP/1.1\r\nHost: 127.0.0.1:9999\r\nContent-Length: 100\r\n\r\npartial',
				);
				setTimeout(() => {
					socket.resetAndDestroy();
					resolve();
				}, 40);
			});
			socket.on('error', reject);
		});

		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(checkCalls).toBe(0);
	});

	it('finding 4: attributes only upstream transport/407 errors to circuit breaker and honours CONNECT 429/503 Retry-After', async () => {
		let mode: '403' | '502' | '429' | '407' = '403';
		const upstream = http.createServer((_req, res) => {
			if (mode === '407') {
				res.writeHead(407).end('proxy auth required');
				return;
			}
			res.writeHead(Number(mode)).end(`status-${mode}`);
		});
		upstream.on('connect', (_req, socket) => {
			if (mode === '403') {
				socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
			} else if (mode === '502') {
				socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
			} else if (mode === '429') {
				socket.write('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 2\r\n\r\n');
			} else {
				socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
			}
			socket.destroy();
		});
		await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
		const upstreamPort = (upstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					upstream.closeAllConnections();
					upstream.close(() => resolve());
				}),
		);

		const { rotator, client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [`http://127.0.0.1:${upstreamPort}`],
			allowPrivateTargets: true,
			defaultRate: { rate: 100, periodMs: 1_000, burst: 20 },
			rateLimitMode: 'reject',
			breaker: { failureThreshold: 1, cooldownMs: 10_000 },
			logger: { warn: () => {} },
		});

		// HTTP 502 from upstream about a dead target must NOT trip the breaker.
		mode = '502';
		const http502 = await request('http://dead-http.example/page', { dispatcher: client });
		expect(http502.statusCode).toBe(502);
		await http502.body.dump();
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('closed');

		// 403 and 502 CONNECT target outcomes must NOT trip the upstream breaker.
		mode = '403';
		const r403 = await sendRawConnect(rotator.port, 'blocked.example:443');
		expect(r403.statusCode).toBe(403);
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('closed');

		mode = '502';
		const r502 = await sendRawConnect(rotator.port, 'dead-target.example:443');
		expect(r502.statusCode).toBe(502);
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('closed');

		// 429 with Retry-After must NOT trip the breaker AND must pause that host.
		mode = '429';
		const r429 = await sendRawConnect(rotator.port, 'rate-limited.example:443');
		expect(r429.statusCode).toBe(429);
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('closed');

		// Immediate second request to the paused host is rejected by the rotator's host pause (without hitting upstream).
		mode = '403';
		const pausedReply = await sendRawConnect(rotator.port, 'rate-limited.example:443');
		expect(pausedReply.statusCode).toBe(429);
		expect(pausedReply.headers['retry-after']).toBeDefined();

		// 407 Proxy Authentication Required IS an upstream fault and trips the breaker to open.
		mode = '407';
		const r407 = await sendRawConnect(rotator.port, 'auth-check.example:443');
		expect(r407.statusCode).toBe(502);
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('open');
	});

	it('finding 5: destroys client response promptly when upstream body stream errors after writeHead', async () => {
		const brokenTarget = http.createServer((req, res) => {
			res.writeHead(200, {
				'content-type': 'text/plain',
				'content-length': '10000',
			});
			res.write('partial-body');
			setTimeout(() => {
				req.socket.resetAndDestroy();
			}, 25);
		});
		await new Promise<void>((resolve) => brokenTarget.listen(0, '127.0.0.1', resolve));
		const targetPort = (brokenTarget.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					brokenTarget.closeAllConnections();
					brokenTarget.close(() => resolve());
				}),
		);

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [],
			allowDirectWhenEmpty: true,
			allowPrivateTargets: true,
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
			logger: { warn: () => {} },
		});

		const response = await request(`http://127.0.0.1:${targetPort}/truncated`, { dispatcher: client });
		expect(response.statusCode).toBe(200);
		// Reading the truncated body must reject promptly rather than hanging forever.
		await expect(response.body.text()).rejects.toThrow(Error);
	}, 3_000);

	it('finding 7: increments rotator.throttled at most once per throttled client request under wait-mode contention', async () => {
		const target = http.createServer((_req, res) => {
			res.writeHead(200).end('ok');
		});
		await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
		const targetPort = (target.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));

		const reader = new TestMetricReader();
		const provider = new MeterProvider({ readers: [reader] });
		cleanups.push(() => provider.shutdown());

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [],
			allowDirectWhenEmpty: true,
			allowPrivateTargets: true,
			defaultRate: { rate: 20, periodMs: 1_000, burst: 1 },
			rateLimitMode: 'wait',
			meter: provider.getMeter('finding-7-test'),
		});

		const responses = await Promise.all(
			Array.from({ length: 5 }, (_, i) => request(`http://127.0.0.1:${targetPort}/r-${i}`, { dispatcher: client })),
		);
		for (const res of responses) {
			expect(res.statusCode).toBe(200);
			await res.body.dump();
		}

		const collected = await reader.collect();
		const metrics = collected.resourceMetrics.scopeMetrics[0]?.metrics ?? [];
		const reqSum = (metrics.find((m) => m.descriptor.name === 'rotator.requests')?.dataPoints ?? []).reduce(
			(sum, dp) => sum + Number(dp.value),
			0,
		);
		const throttledSum = (metrics.find((m) => m.descriptor.name === 'rotator.throttled')?.dataPoints ?? []).reduce(
			(sum, dp) => sum + Number(dp.value),
			0,
		);
		expect(reqSum).toBe(5);
		expect(throttledSum).toBeLessThanOrEqual(4);
		expect(throttledSum).toBeGreaterThanOrEqual(1);
	});

	it('finding 9: shares one normalized bucket key across HTTP and CONNECT default ports and splits server.address/server.port', async () => {
		const upstream = http.createServer((_req, res) => {
			res.writeHead(200).end('http-ok');
		});
		upstream.on('connect', (_req, socket) => {
			socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			socket.end();
		});
		await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
		const upstreamPort = (upstream.address() as AddressInfo).port;
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					upstream.closeAllConnections();
					upstream.close(() => resolve());
				}),
		);

		const reader = new TestMetricReader();
		const provider = new MeterProvider({ readers: [reader] });
		cleanups.push(() => provider.shutdown());

		const { rotator, client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [`http://127.0.0.1:${upstreamPort}`],
			defaultRate: { rate: 1, periodMs: 60_000, burst: 1 },
			rateLimitMode: 'reject',
			resolveHost: async () => ['93.184.216.34'],
			meter: provider.getMeter('finding-9-test'),
		});

		// HTTP default port 80 consumes the bucket for shared.example.
		const httpRes = await request('http://SHARED.EXAMPLE./page', { dispatcher: client });
		expect(httpRes.statusCode).toBe(200);
		await httpRes.body.dump();

		// CONNECT shared.example:80 must share the exact same bucket and be throttled with 429.
		const connectRes = await sendRawConnect(rotator.port, 'shared.example:80');
		expect(connectRes.statusCode).toBe(429);

		const collected = await reader.collect();
		const metrics = collected.resourceMetrics.scopeMetrics[0]?.metrics ?? [];
		const throttled = metrics.find((m) => m.descriptor.name === 'rotator.throttled');
		expect(throttled?.dataPoints).toEqual([
			expect.objectContaining({
				value: 1,
				attributes: {
					'server.address': 'shared.example',
					'server.port': 80,
					'rotator.throttle.reason': 'rate_limit',
				},
			}),
		]);
	});

	it('finding 12: does not retry non-idempotent methods (POST, PATCH) on 429 or 503', async () => {
		let postHits = 0;
		let patchHits = 0;
		const target = http.createServer((req, res) => {
			if (req.method === 'POST') {
				postHits += 1;
				res.writeHead(429, { 'retry-after': '1' }).end('too-many');
				return;
			}
			if (req.method === 'PATCH') {
				patchHits += 1;
				res.writeHead(503).end('unavailable');
				return;
			}
			res.writeHead(200).end('ok');
		});
		await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
		const targetPort = (target.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [],
			allowDirectWhenEmpty: true,
			allowPrivateTargets: true,
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
			backoff: { baseDelayMs: 10, maxDelayMs: 100, maxAttempts: 3 },
		});

		const postRes = await request(`http://127.0.0.1:${targetPort}/submit`, {
			method: 'POST',
			body: 'payload',
			dispatcher: client,
		});
		expect(postRes.statusCode).toBe(429);
		expect(await postRes.body.text()).toBe('too-many');
		expect(postHits).toBe(1);

		const patchRes = await request(`http://127.0.0.1:${targetPort}/item`, {
			method: 'PATCH',
			body: 'delta',
			dispatcher: client,
		});
		expect(patchRes.statusCode).toBe(503);
		expect(await patchRes.body.text()).toBe('unavailable');
		expect(patchHits).toBe(1);
	});

	it('finding 14: logs caught errors at warn without leaking credentials', async () => {
		const deadPort = await getUnusedPort();
		const warnEntries: Array<{ message: string; context?: Record<string, unknown> }> = [];
		const logger: RotatorLogger = {
			warn(message, context) {
				warnEntries.push({ message, context });
			},
		};

		const { client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [`http://auto:super-secret-log-pw@127.0.0.1:${deadPort}`],
			allowPrivateTargets: true,
			defaultRate: { rate: 100, periodMs: 1_000, burst: 10 },
			logger,
		});

		const res = await request('http://example.test/fail', { dispatcher: client });
		expect(res.statusCode).toBe(502);
		await res.body.dump();

		expect(warnEntries.length).toBeGreaterThanOrEqual(1);
		const serialized = JSON.stringify(warnEntries);
		expect(serialized).not.toContain('super-secret-log-pw');
	});

	it('finding 15: refuses loopback, link-local (metadata), and unspecified targets with 403 problem+json by default', async () => {
		const target = http.createServer((_req, res) => {
			res.writeHead(200).end('should-never-reach');
		});
		await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
		const targetPort = (target.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((resolve) => target.close(() => resolve())));

		const { rotator, client } = await startRotator({
			host: '127.0.0.1',
			port: 0,
			upstreams: [],
			allowDirectWhenEmpty: true,
			// allowPrivateTargets omitted -> defaults to false
		});

		const loopbackHttp = await request(`http://127.0.0.1:${targetPort}/secret`, { dispatcher: client });
		expect(loopbackHttp.statusCode).toBe(403);
		expect(String(loopbackHttp.headers['content-type'])).toContain('application/problem+json');
		const loopbackProblem = (await loopbackHttp.body.json()) as { status: number; title: string };
		expect(loopbackProblem.status).toBe(403);

		const metadataHttp = await request('http://169.254.169.254/latest/meta-data/', { dispatcher: client });
		expect(metadataHttp.statusCode).toBe(403);
		expect(String(metadataHttp.headers['content-type'])).toContain('application/problem+json');
		await metadataHttp.body.dump();

		const loopbackConnect = await sendRawConnect(rotator.port, `127.0.0.1:${targetPort}`);
		expect(loopbackConnect.statusCode).toBe(403);
		expect(loopbackConnect.headers['content-type']).toContain('application/problem+json');
		expect((JSON.parse(loopbackConnect.body) as { status: number }).status).toBe(403);

		const linkLocalIpv6Connect = await sendRawConnect(rotator.port, '[fe80::1]:443');
		expect(linkLocalIpv6Connect.statusCode).toBe(403);
		expect(linkLocalIpv6Connect.headers['content-type']).toContain('application/problem+json');

		const unspecifiedConnect = await sendRawConnect(rotator.port, '0.0.0.0:80');
		expect(unspecifiedConnect.statusCode).toBe(403);
		expect(unspecifiedConnect.headers['content-type']).toContain('application/problem+json');
	});
});
