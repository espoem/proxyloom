import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { ProxyAgent } from 'undici';
import { createRotatorProxyServer, type RotatorProxyServer, type RotatorProxyServerOptions } from './proxy-server.js';
import type { RateLimitStore } from './rate-limit/store.js';

export class TestMetricReader extends MetricReader {
	protected override async onForceFlush(): Promise<void> {}
	protected override async onShutdown(): Promise<void> {}
}

/** Drains registered cleanups in LIFO order; seam specs call this from `afterEach`. */
export async function drainCleanups(cleanups: Array<() => Promise<void>>): Promise<void> {
	while (cleanups.length > 0) {
		const fn = cleanups.pop();
		if (fn) {
			await fn();
		}
	}
}

/** Starts a rotator plus a `ProxyAgent` client through it, registering both closes on `cleanups`. */
export async function startSeamRotator(
	cleanups: Array<() => Promise<void>>,
	options: RotatorProxyServerOptions,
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

export interface RawReply {
	readonly statusCode: number;
	readonly headers: Record<string, string>;
	readonly body: string;
}

export function parseRawReply(raw: string): RawReply {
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

/** Sends a raw CONNECT; resolves on the reply's `end`, or as soon as a 200 tunnel line arrives. */
export function sendRawConnect(port: number, authority: string): Promise<RawReply> {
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
export function proxyGet(port: number, absoluteUrl: string): Promise<RawReply> {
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

export interface TargetServer {
	readonly url: string;
	readonly host: string;
	readonly port: number;
	close(): Promise<void>;
}

export async function startTargetServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TargetServer> {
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

export interface StubServer {
	readonly port: number;
	readonly connectTargets: string[];
	readonly requestUrls: string[];
	readonly requestHosts: string[];
	close(): Promise<void>;
}

export interface StubHandlers {
	onRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
	onConnect?: (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void;
}

export function echoConnect(_req: http.IncomingMessage, socket: net.Socket): void {
	socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
	socket.on('data', (data) => socket.write(data));
}

export async function startStub(handlers: StubHandlers): Promise<StubServer> {
	const connectTargets: string[] = [];
	const requestUrls: string[] = [];
	const requestHosts: string[] = [];
	const sockets = new Set<net.Socket>();
	const server = http.createServer((req, res) => {
		requestUrls.push(req.url ?? '');
		requestHosts.push(req.headers.host ?? '');
		(handlers.onRequest ?? ((_req, response) => response.writeHead(200).end('stub-ok')))(req, res);
	});
	server.on('connect', (req, socket, head) => {
		connectTargets.push(req.url ?? '');
		sockets.add(socket as net.Socket);
		socket.on('close', () => sockets.delete(socket as net.Socket));
		socket.on('error', () => {});
		(handlers.onConnect ?? echoConnect)(req, socket as net.Socket, head);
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

export interface LocalUpstreamProxy {
	readonly name: string;
	readonly url: string;
	hits: number;
	connectHits: number;
	failing: boolean;
	close(): Promise<void>;
}

export async function startLocalUpstreamProxy(name: string): Promise<LocalUpstreamProxy> {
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

/** A TCP echo server answering the first chunk with `echo:<chunk>` and closing; the CONNECT tests' target. */
export async function startEchoServer(hostname = '127.0.0.1'): Promise<{ port: number; close(): Promise<void> }> {
	const server = net.createServer((socket) => {
		socket.once('data', (chunk) => {
			socket.end(`echo:${chunk.toString('utf8')}`);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, hostname, resolve));
	return {
		port: (server.address() as AddressInfo).port,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

export async function getUnusedPort(): Promise<number> {
	const srv = net.createServer();
	await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
	const { port } = srv.address() as AddressInfo;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

/** Wraps a backing store counting `checkAndConsume` calls, so a test can prove how many GCRA slots were consumed. */
export function countingRateLimitStore(backing: RateLimitStore): { store: RateLimitStore; calls(): number } {
	let checkCalls = 0;
	const store: RateLimitStore = {
		checkAndConsume(key, policy, nowMs) {
			checkCalls += 1;
			return backing.checkAndConsume(key, policy, nowMs);
		},
		pause: (key, durationMs, nowMs) => backing.pause(key, durationMs, nowMs),
		close: () => backing.close(),
	};
	return {
		store,
		calls: () => checkCalls,
	};
}
