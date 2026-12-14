import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import type { RotatorLogger } from './logger.js';
import { createRotatorProxyServer, type RotatorProxyServer } from './proxy-server.js';
import { InMemoryRateLimitStore } from './rate-limit/memory-store.js';
import type { RateLimitStore } from './rate-limit/store.js';

class TestMetricReader extends MetricReader {
	protected override async onForceFlush(): Promise<void> {}
	protected override async onShutdown(): Promise<void> {}
}

interface RawReply {
	readonly statusCode: number;
	readonly headers: Record<string, string>;
	readonly body: string;
}

function parseRawReply(raw: string): RawReply {
	const sep = raw.indexOf('\r\n\r\n');
	const head = sep === -1 ? raw : raw.slice(0, sep);
	const body = sep === -1 ? '' : raw.slice(sep + 4);
	const lines = head.split('\r\n');
	const headers: Record<string, string> = {};
	for (const line of lines.slice(1)) {
		const colon = line.indexOf(':');
		if (colon !== -1) {
			headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
		}
	}
	return { statusCode: Number(/^HTTP\/1\.\d\s+(\d+)/.exec(lines[0] ?? '')?.[1] ?? 0), headers, body };
}

function sendRawConnect(port: number, authority: string): Promise<RawReply> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, '127.0.0.1', () => {
			socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
		});
		const chunks: Buffer[] = [];
		socket.on('data', (chunk) => {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			const reply = parseRawReply(Buffer.concat(chunks).toString('utf8'));
			// An established tunnel never ends by itself: the status line is the answer.
			if (reply.statusCode === 200) {
				socket.destroy();
				resolve(reply);
			}
		});
		socket.on('end', () => resolve(parseRawReply(Buffer.concat(chunks).toString('utf8'))));
		socket.on('error', reject);
	});
}

/** Absolute-form GET through the rotator's plain HTTP path. */
function proxyGet(port: number, absoluteUrl: string): Promise<RawReply> {
	return new Promise((resolve, reject) => {
		const req = http.request({ hostname: '127.0.0.1', port, method: 'GET', path: absoluteUrl, agent: false }, (res) => {
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.on('end', () => {
				const headers: Record<string, string> = {};
				for (const [key, value] of Object.entries(res.headers)) {
					headers[key] = Array.isArray(value) ? value.join(',') : (value ?? '');
				}
				resolve({ statusCode: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') });
			});
			res.on('error', reject);
		});
		req.on('error', reject);
		req.end();
	});
}

interface StubServer {
	readonly port: number;
	readonly connectTargets: string[];
	readonly requestUrls: string[];
	readonly requestHosts: string[];
	close(): Promise<void>;
}

interface StubHandlers {
	onRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
	onConnect?: (req: http.IncomingMessage, socket: net.Socket) => void;
}

async function startStub(handlers: StubHandlers): Promise<StubServer> {
	const connectTargets: string[] = [];
	const requestUrls: string[] = [];
	const requestHosts: string[] = [];
	const sockets = new Set<net.Socket>();
	const server = http.createServer((req, res) => {
		requestUrls.push(req.url ?? '');
		requestHosts.push(req.headers.host ?? '');
		(handlers.onRequest ?? ((_req, response) => response.writeHead(200).end('stub-ok')))(req, res);
	});
	server.on('connect', (req, socket) => {
		connectTargets.push(req.url ?? '');
		sockets.add(socket as net.Socket);
		socket.on('close', () => sockets.delete(socket as net.Socket));
		socket.on('error', () => {});
		(handlers.onConnect ?? echoConnect)(req, socket as net.Socket);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		port: (server.address() as AddressInfo).port,
		connectTargets,
		requestUrls,
		requestHosts,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				// CONNECT sockets are detached from the HTTP server and must be destroyed explicitly.
				for (const socket of sockets) {
					socket.destroy();
				}
				server.close(() => resolve());
			}),
	};
}

function echoConnect(_req: http.IncomingMessage, socket: net.Socket): void {
	socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
	socket.on('data', (data) => socket.write(data));
}

const resolver = async (hostname: string): Promise<string[]> => {
	if (hostname === 'rebind.test') {
		return ['127.0.0.1', '169.254.169.254'];
	}
	if (hostname === 'public.test') {
		return ['93.184.216.34'];
	}
	throw new Error(`unexpected lookup for ${hostname}`);
};

describe('Rotator proxy server, second review round', () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function stub(handlers: StubHandlers = {}): Promise<StubServer> {
		const server = await startStub(handlers);
		cleanups.push(() => server.close());
		return server;
	}

	async function startRotator(options: Parameters<typeof createRotatorProxyServer>[0]): Promise<RotatorProxyServer> {
		const rotator = createRotatorProxyServer({
			host: '127.0.0.1',
			port: 0,
			resolveHost: async () => ['93.184.216.34'],
			...options,
		});
		await rotator.listen();
		cleanups.push(() => rotator.close());
		return rotator;
	}

	const quietLogger: RotatorLogger = { warn: () => {} };
	const roomyRate = { rate: 1_000, periodMs: 1_000, burst: 1_000 };

	describe('F2 resolved-address destination policy', () => {
		it('refuses names resolving to blocked addresses on the direct HTTP and CONNECT paths', async () => {
			const rotator = await startRotator({
				upstreams: [],
				defaultRate: roomyRate,
				resolveHost: resolver,
				logger: quietLogger,
			});

			const connect = await sendRawConnect(rotator.port, 'rebind.test:443');
			expect(connect.statusCode).toBe(403);
			expect(connect.headers['content-type']).toContain('application/problem+json');

			const plain = await proxyGet(rotator.port, 'http://rebind.test/secret');
			expect(plain.statusCode).toBe(403);
			expect(plain.headers['content-type']).toContain('application/problem+json');
		});

		it('refuses blocked resolved addresses before any CONNECT or request reaches an upstream proxy', async () => {
			const upstream = await stub();
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				resolveHost: resolver,
				logger: quietLogger,
			});

			expect((await sendRawConnect(rotator.port, 'rebind.test:443')).statusCode).toBe(403);
			expect((await proxyGet(rotator.port, 'http://rebind.test/secret')).statusCode).toBe(403);
			expect(upstream.connectTargets).toEqual([]);
			expect(upstream.requestUrls).toEqual([]);
		});

		it('still serves a name that resolves to a public address through an upstream proxy', async () => {
			const upstream = await stub();
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				resolveHost: resolver,
				logger: quietLogger,
			});

			expect((await sendRawConnect(rotator.port, 'public.test:443')).statusCode).toBe(200);
			expect(upstream.connectTargets).toEqual(['93.184.216.34:443']);

			const plain = await proxyGet(rotator.port, 'http://public.test/page');
			expect(plain.statusCode).toBe(200);
			expect(plain.body).toBe('stub-ok');
			expect(upstream.requestUrls).toEqual(['http://93.184.216.34/page']);
			expect(upstream.requestHosts).toEqual(['public.test']);
		});

		it('sends the upstream only the checked address, so a rebinding name never reaches it (D2)', async () => {
			const upstream = await stub();
			let lookups = 0;
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				// A rebinding DNS server: public on the first answer, loopback on any later one.
				resolveHost: async () => {
					lookups += 1;
					return lookups === 1 ? ['93.184.216.34'] : ['127.0.0.1'];
				},
				logger: quietLogger,
			});

			expect((await sendRawConnect(rotator.port, 'rebind.test:443')).statusCode).toBe(200);
			expect(lookups).toBe(1);
			expect(upstream.connectTargets).toEqual(['93.184.216.34:443']);
			expect(JSON.stringify(upstream.connectTargets)).not.toContain('rebind');
		});

		it('brackets an IPv6 checked address in CONNECT and in the absolute-form URL', async () => {
			const upstream = await stub();
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				resolveHost: async () => ['2606:4700:4700::1111'],
				logger: quietLogger,
			});

			expect((await sendRawConnect(rotator.port, 'v6.test:443')).statusCode).toBe(200);
			expect(upstream.connectTargets).toEqual(['[2606:4700:4700::1111]:443']);
			expect((await proxyGet(rotator.port, 'http://v6.test/p')).statusCode).toBe(200);
			expect(upstream.requestUrls).toEqual(['http://[2606:4700:4700::1111]/p']);
			expect(upstream.requestHosts).toEqual(['v6.test']);
		});

		it('drops userinfo from the client target URL before relaying (D7)', async () => {
			const upstream = await stub();
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				resolveHost: resolver,
				logger: quietLogger,
			});

			const reply = await proxyGet(rotator.port, 'http://user:s3cret@public.test/page');
			expect(reply.statusCode).toBe(200);
			expect(upstream.requestUrls).toEqual(['http://93.184.216.34/page']);
			expect(upstream.requestHosts).toEqual(['public.test']);
			expect(JSON.stringify(upstream.requestUrls)).not.toContain('s3cret');
		});

		it('connects to the single resolved address while keeping Host as the name (no second lookup)', async () => {
			let hostHeader: string | undefined;
			const target = await stub({
				onRequest: (req, res) => {
					hostHeader = req.headers.host;
					res.writeHead(200).end('pinned-ok');
				},
			});
			let lookups = 0;
			const rotator = await startRotator({
				upstreams: [],
				allowPrivateTargets: true,
				defaultRate: roomyRate,
				resolveHost: async (hostname) => {
					lookups += 1;
					expect(hostname).toBe('pinned.test');
					return ['127.0.0.1'];
				},
				logger: quietLogger,
			});

			const plain = await proxyGet(rotator.port, `http://pinned.test:${target.port}/x`);
			expect(plain.statusCode).toBe(200);
			expect(plain.body).toBe('pinned-ok');
			expect(hostHeader).toBe(`pinned.test:${target.port}`);
			expect(lookups).toBe(1);

			lookups = 0;
			const socket = net.connect(rotator.port, '127.0.0.1');
			cleanups.push(async () => {
				socket.destroy();
			});
			socket.write(`CONNECT pinned.test:${target.port} HTTP/1.1\r\nHost: pinned.test:${target.port}\r\n\r\n`);
			const established = await new Promise<string>((resolve) =>
				socket.once('data', (data) => resolve(data.toString())),
			);
			expect(established).toContain('200');
			expect(lookups).toBe(1);
		});
	});

	it('F3: close() destroys open CONNECT tunnels and resolves within 1 s', async () => {
		for (const viaUpstream of [false, true]) {
			const echo = await stub();
			const upstream = viaUpstream ? await stub() : undefined;
			const rotator = createRotatorProxyServer({
				host: '127.0.0.1',
				port: 0,
				upstreams: upstream ? [`http://127.0.0.1:${upstream.port}`] : [],
				allowPrivateTargets: true,
				defaultRate: roomyRate,
				logger: quietLogger,
			});
			await rotator.listen();

			const client = net.connect(rotator.port, '127.0.0.1');
			client.on('error', () => {});
			client.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`);
			await new Promise<void>((resolve) => client.once('data', () => resolve()));

			const outcome = await Promise.race([
				rotator.close().then(() => 'closed' as const),
				delay(1_000).then(() => 'timeout' as const),
			]);
			client.destroy();
			expect(`${viaUpstream ? 'upstream' : 'direct'} tunnel: ${outcome}`).toBe(
				`${viaUpstream ? 'upstream' : 'direct'} tunnel: closed`,
			);
		}
	});

	it('F5: a failing rateLimitStore.pause is logged at warn and does not count against the upstream', async () => {
		const upstream = await stub({
			onRequest: (_req, res) => res.writeHead(429, { 'retry-after': '2' }).end('slow-down'),
			onConnect: (_req, socket) => {
				socket.write('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 2\r\n\r\n');
				socket.destroy();
			},
		});
		const backing = new InMemoryRateLimitStore({ sweepIntervalMs: 0 });
		const brokenPauseStore: RateLimitStore = {
			checkAndConsume: (key, policy, nowMs) => backing.checkAndConsume(key, policy, nowMs),
			pause: () => Promise.reject(new Error('valkey down')),
			close: () => backing.close(),
		};
		const warnings: string[] = [];
		const rotator = await startRotator({
			upstreams: [`http://127.0.0.1:${upstream.port}`],
			defaultRate: roomyRate,
			rateLimitStore: brokenPauseStore,
			breaker: { failureThreshold: 1, cooldownMs: 60_000 },
			backoff: { baseDelayMs: 10, maxDelayMs: 50, maxAttempts: 0 },
			logger: { warn: (message) => warnings.push(message) },
		});

		const connect = await sendRawConnect(rotator.port, 'busy.example:443');
		expect(connect.statusCode).toBe(429);
		expect(upstream.connectTargets).toEqual(['93.184.216.34:443']);

		const plain = await proxyGet(rotator.port, 'http://busy.example/page');
		expect(plain.statusCode).toBe(429);
		expect(plain.body).toBe('slow-down');

		expect(rotator.pool.getSnapshots()[0]).toMatchObject({ state: 'closed', failures: 0 });
		expect(warnings.filter((message) => /pause/i.test(message)).length).toBeGreaterThanOrEqual(2);
	});

	async function halfOpenUpstream(replyOnConnect: string) {
		let mode: 'drop' | 'reply' = 'drop';
		const upstream = await stub({
			onConnect: (_req, socket) => {
				if (mode === 'drop') {
					socket.destroy();
					return;
				}
				socket.write(replyOnConnect);
				socket.destroy();
			},
		});
		let nowMs = 1_000_000;
		const rotator = await startRotator({
			upstreams: [`http://127.0.0.1:${upstream.port}`],
			defaultRate: roomyRate,
			clock: { now: () => nowMs },
			breaker: { failureThreshold: 1, cooldownMs: 50, halfOpenMaxProbes: 1 },
			logger: quietLogger,
		});
		// A transport failure opens the breaker, then advancing the fake clock past the cool-down moves it to half-open.
		await sendRawConnect(rotator.port, 'trip.example:443');
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('open');
		nowMs += 50;
		expect(rotator.pool.getSnapshots()[0]?.state).toBe('half-open');
		mode = 'reply';
		return rotator;
	}

	describe('F7 a half-open upstream that answers proves it works', () => {
		it('closes the breaker on a CONNECT reply of 403', async () => {
			const rotator = await halfOpenUpstream('HTTP/1.1 403 Forbidden\r\n\r\n');
			expect((await sendRawConnect(rotator.port, 'blocked.example:443')).statusCode).toBe(403);
			expect(rotator.pool.getSnapshots()[0]?.state).toBe('closed');
		});

		it('closes the breaker when the tunnel for an https target is refused with 403', async () => {
			const rotator = await halfOpenUpstream('HTTP/1.1 403 Forbidden\r\n\r\n');
			const reply = await proxyGet(rotator.port, 'https://blocked.example/page');
			expect(reply.statusCode).toBe(403);
			expect(rotator.pool.getSnapshots()[0]?.state).toBe('closed');
		});
	});

	describe('F9 407 attribution on the plain HTTP path', () => {
		it('treats a 407 from the target as a target response in direct mode', async () => {
			const target = await stub({
				onRequest: (_req, res) => res.writeHead(407, { 'proxy-authenticate': 'Basic realm="corp"' }).end('target-407'),
			});
			const rotator = await startRotator({
				upstreams: [],
				allowPrivateTargets: true,
				defaultRate: roomyRate,
				logger: quietLogger,
			});

			const reply = await proxyGet(rotator.port, `http://127.0.0.1:${target.port}/x`);
			expect(reply.statusCode).toBe(407);
			expect(reply.body).toBe('target-407');
		});

		it('counts a 407 with Proxy-Authenticate against the upstream proxy and fails over', async () => {
			const upstream = await stub({
				onRequest: (_req, res) => res.writeHead(407, { 'proxy-authenticate': 'Basic realm="proxy"' }).end(),
			});
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				breaker: { failureThreshold: 5, cooldownMs: 60_000 },
				logger: quietLogger,
			});

			const reply = await proxyGet(rotator.port, 'http://auth.example/x');
			expect(reply.statusCode).toBe(502);
			expect(rotator.pool.getSnapshots()[0]).toMatchObject({ failures: 1 });
		});

		it('passes a 407 without Proxy-Authenticate through as a target response even with an upstream', async () => {
			const upstream = await stub({ onRequest: (_req, res) => res.writeHead(407).end('relayed-407') });
			const rotator = await startRotator({
				upstreams: [`http://127.0.0.1:${upstream.port}`],
				defaultRate: roomyRate,
				breaker: { failureThreshold: 1, cooldownMs: 60_000 },
				logger: quietLogger,
			});

			const reply = await proxyGet(rotator.port, 'http://relay.example/x');
			expect(reply.statusCode).toBe(407);
			expect(reply.body).toBe('relayed-407');
			expect(rotator.pool.getSnapshots()[0]).toMatchObject({ state: 'closed', failures: 0 });
		});
	});

	it('F8: a host-only rate policy shares one budget across ports, and the port stays a metric attribute', async () => {
		const targetA = await stub();
		const targetB = await stub();
		const reader = new TestMetricReader();
		const provider = new MeterProvider({ readers: [reader] });
		cleanups.push(() => provider.shutdown());
		const rotator = await startRotator({
			upstreams: [],
			allowPrivateTargets: true,
			defaultRate: roomyRate,
			hostRates: new Map([['127.0.0.1', { rate: 1, periodMs: 60_000, burst: 1 }]]),
			rateLimitMode: 'reject',
			meter: provider.getMeter('f8'),
			logger: quietLogger,
		});

		expect((await proxyGet(rotator.port, `http://127.0.0.1:${targetA.port}/a`)).statusCode).toBe(200);
		expect((await proxyGet(rotator.port, `http://127.0.0.1:${targetB.port}/b`)).statusCode).toBe(429);

		const collected = await reader.collect();
		const metrics = collected.resourceMetrics.scopeMetrics[0]?.metrics ?? [];
		const throttled = metrics.find((metric) => metric.descriptor.name === 'rotator.throttled');
		expect(throttled?.dataPoints).toEqual([
			expect.objectContaining({
				attributes: expect.objectContaining({ 'server.address': '127.0.0.1', 'server.port': targetB.port }),
			}),
		]);
	});

	it('F11: a paused client stops the rotator from reading the target body', async () => {
		const total = 16 * 1024 * 1024;
		const chunk = Buffer.alloc(256 * 1024, 97);
		let produced = 0;
		let needsDrain = false;
		const target = http.createServer((_req, res) => {
			res.writeHead(200, { 'content-length': String(total) });
			let remaining = total;
			res.on('close', () => {
				remaining = 0;
			});
			const pump = (): void => {
				while (remaining > 0) {
					const flushed = res.write(chunk);
					produced += chunk.length;
					remaining -= chunk.length;
					if (!flushed) {
						needsDrain = true;
						res.once('drain', () => {
							needsDrain = false;
							pump();
						});
						return;
					}
				}
				res.end();
			};
			pump();
		});
		await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
		cleanups.push(
			() =>
				new Promise<void>((resolve) => {
					target.closeAllConnections();
					target.close(() => resolve());
				}),
		);
		const rotator = await startRotator({
			upstreams: [],
			allowPrivateTargets: true,
			defaultRate: roomyRate,
			logger: quietLogger,
		});

		const port = (target.address() as AddressInfo).port;
		const client = net.connect(rotator.port, '127.0.0.1');
		client.on('error', () => {});
		cleanups.push(async () => {
			client.destroy();
		});
		let received = 0;
		client.on('data', (data: Buffer) => {
			received += data.length;
		});
		client.write(`GET http://127.0.0.1:${port}/big HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
		client.pause();

		// Wait for the source to stop moving. The state is judged below, not the time it took to get there.
		let previous = -1;
		let stableSamples = 0;
		while (stableSamples < 8) {
			await delay(5);
			stableSamples = produced === previous ? stableSamples + 1 : 0;
			previous = produced;
		}

		// With backpressure the source is blocked on 'drain' after a few MiB. A buffering rotator keeps
		// reading until the whole body is produced, so the source never waits for a drain.
		expect(needsDrain).toBe(true);
		expect(produced).toBeLessThan(total / 2);

		client.resume();
		await new Promise<void>((resolve) => {
			const poll = setInterval(() => {
				if (received >= total) {
					clearInterval(poll);
					resolve();
				}
			}, 5);
		});
		expect(produced).toBe(total);
	});

	it('F13: logs the CONNECT target as host:port, never the raw request target', async () => {
		const backing = new InMemoryRateLimitStore({ sweepIntervalMs: 0 });
		const policy = { rate: 1, periodMs: 5_000, burst: 1 };
		await backing.checkAndConsume('host.example', policy);
		const entries: Array<{ message: string; context?: Record<string, unknown> }> = [];
		const rotator = await startRotator({
			upstreams: [],
			defaultRate: policy,
			rateLimitStore: backing,
			rateLimitMode: 'wait',
			maxWaitMs: 10_000,
			resolveHost: async () => ['93.184.216.34'],
			logger: { warn: (message, context) => entries.push({ message, context }) },
		});

		await new Promise<void>((resolve, reject) => {
			const client = net.connect(rotator.port, '127.0.0.1', () => {
				client.write('CONNECT HOST.Example.:443 HTTP/1.1\r\nHost: HOST.Example.:443\r\n\r\n');
				setTimeout(() => {
					client.resetAndDestroy();
					resolve();
				}, 60);
			});
			client.on('error', reject);
		});
		await delay(80);

		const early = entries.filter((entry) => /before tunnel established/.test(entry.message));
		expect(early.length).toBeGreaterThanOrEqual(1);
		for (const entry of early) {
			expect(entry.context?.['target']).toBe('host.example:443');
		}
		expect(JSON.stringify(entries)).not.toContain('HOST.Example');
	});
});
