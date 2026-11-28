import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Meter } from '@opentelemetry/api';
import { Agent, ProxyAgent, request as undiciRequest, type Dispatcher } from 'undici';
import { computeBackoffDelay, DEFAULT_BACKOFF_POLICY, type BackoffPolicy } from './backoff.js';
import type { CircuitBreakerOptions } from './circuit-breaker.js';
import { systemClock, systemSleep, type Clock, type RandomFn, type SleepFn } from './clock.js';
import type { RateLimitMode } from './config.js';
import { checkDestinationPolicy, formatAuthority, normalizeBucketKey, normalizeHost } from './destination-policy.js';
import { createStderrLogger, formatSafeError, type RotatorLogger } from './logger.js';
import { createRotatorMetrics, type RotatorMetrics } from './metrics.js';
import { InMemoryRateLimitStore } from './rate-limit/memory-store.js';
import type { RateLimitPolicy, RateLimitStore } from './rate-limit/store.js';
import { UpstreamPool, type UpstreamHandle } from './upstream-pool.js';

const HOP_BY_HOP_HEADERS = new Set([
	'connection',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'proxy-connection',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
]);

// RFC 9110 section 9.2.2 idempotent methods eligible for automatic 429/503 retries.
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE']);

const UNDICI_TUNNEL_STATUS_RE = /Proxy response \((\d+)\) !== 200 when HTTP Tunneling/;
const MAX_BUFFERED_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_RATE_POLICY: RateLimitPolicy = { rate: 5, periodMs: 1_000, burst: 1 };

export interface RotatorProxyServerOptions {
	readonly host?: string;
	readonly port?: number;
	readonly upstreams?: readonly string[];
	readonly allowDirectWhenEmpty?: boolean;
	readonly allowPrivateTargets?: boolean;
	readonly defaultRate?: RateLimitPolicy;
	readonly hostRates?: ReadonlyMap<string, RateLimitPolicy>;
	readonly rateLimitMode?: RateLimitMode;
	readonly maxWaitMs?: number;
	readonly rateLimitStore?: RateLimitStore;
	readonly breaker?: Omit<CircuitBreakerOptions, 'clock' | 'onStateChange'>;
	readonly backoff?: BackoffPolicy;
	readonly requestTimeoutMs?: number;
	readonly clock?: Clock;
	readonly sleep?: SleepFn;
	readonly random?: RandomFn;
	readonly meter?: Meter;
	readonly logger?: RotatorLogger;
}

export interface RotatorProxyServer {
	readonly server: http.Server;
	readonly pool: UpstreamPool;
	readonly rateLimitStore: RateLimitStore;
	readonly metrics: RotatorMetrics;
	readonly host: string;
	readonly port: number;
	readonly url: string;
	listen(): Promise<AddressInfo>;
	close(): Promise<void>;
}

interface ParsedTarget {
	readonly host: string;
	readonly port: number;
	readonly bucketKey: string;
}

type UpstreamConnectResult =
	| { readonly ok: true; readonly socket: Duplex; readonly head: Buffer }
	| {
			readonly ok: false;
			readonly kind: 'proxy_auth';
			readonly statusCode: 407;
			readonly headers: http.IncomingHttpHeaders;
	  }
	| {
			readonly ok: false;
			readonly kind: 'target_status';
			readonly statusCode: number;
			readonly statusMessage: string;
			readonly headers: http.IncomingHttpHeaders;
	  };

function filterHeaders(
	rawHeaders: Record<string, string | string[] | undefined>,
	omitHost: boolean,
): Record<string, string | string[]> {
	const connectionValues = new Set<string>();
	const connectionHeader = rawHeaders['connection'];
	if (typeof connectionHeader === 'string') {
		for (const token of connectionHeader.split(',')) {
			const normalized = token.trim().toLowerCase();
			if (normalized) {
				connectionValues.add(normalized);
			}
		}
	}

	const filtered: Record<string, string | string[]> = {};
	for (const [key, value] of Object.entries(rawHeaders)) {
		if (value === undefined) {
			continue;
		}
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower) || connectionValues.has(lower)) {
			continue;
		}
		if (omitHost && lower === 'host') {
			continue;
		}
		filtered[lower] = value;
	}
	return filtered;
}

function readSingleHeader(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) {
		return value[0];
	}
	return value;
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
	const method = (req.method ?? 'GET').toUpperCase();
	if (method === 'GET' || method === 'HEAD') {
		return undefined;
	}
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BUFFERED_REQUEST_BODY_BYTES) {
			throw new RangeError(`Request body exceeds ${MAX_BUFFERED_REQUEST_BODY_BYTES} bytes`);
		}
		chunks.push(buf);
	}
	return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function parseConnectTarget(authority: string | undefined): ParsedTarget | undefined {
	if (!authority) {
		return undefined;
	}
	const trimmed = authority.trim();
	let rawHost: string;
	let portStr: string;
	if (trimmed.startsWith('[')) {
		const closing = trimmed.indexOf(']');
		if (closing === -1) {
			return undefined;
		}
		rawHost = trimmed.slice(1, closing);
		portStr = trimmed.slice(closing + 1).replace(/^:/, '') || '443';
	} else {
		const colon = trimmed.lastIndexOf(':');
		if (colon === -1) {
			rawHost = trimmed;
			portStr = '443';
		} else {
			rawHost = trimmed.slice(0, colon);
			portStr = trimmed.slice(colon + 1);
		}
	}
	if (!rawHost || !/^\d+$/.test(portStr)) {
		return undefined;
	}
	const port = Number(portStr);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		return undefined;
	}
	const host = normalizeHost(rawHost);
	if (!host) {
		return undefined;
	}
	return {
		host,
		port,
		bucketKey: normalizeBucketKey(host, port),
	};
}

function parseHttpTarget(targetUrl: URL): ParsedTarget {
	const defaultPort = targetUrl.protocol === 'https:' ? 443 : 80;
	const port = targetUrl.port ? Number(targetUrl.port) : defaultPort;
	const host = normalizeHost(targetUrl.hostname);
	return {
		host,
		port,
		bucketKey: normalizeBucketKey(host, port),
	};
}

function buildProblemJson(status: number, title: string, detail: string): string {
	return JSON.stringify({
		type: 'about:blank',
		title,
		status,
		detail,
	});
}

function buildProxyAuthHeader(upstreamUrl: URL): string | undefined {
	if (!upstreamUrl.username && !upstreamUrl.password) {
		return undefined;
	}
	const credentials = `${decodeURIComponent(upstreamUrl.username)}:${decodeURIComponent(upstreamUrl.password)}`;
	return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
}

function extractUndiciTunnelStatusCode(error: unknown): number | undefined {
	if (!(error instanceof Error)) {
		return undefined;
	}
	const match = UNDICI_TUNNEL_STATUS_RE.exec(error.message);
	if (!match?.[1]) {
		return undefined;
	}
	const status = Number(match[1]);
	return Number.isInteger(status) ? status : undefined;
}

function pipeSockets(clientSocket: Duplex, remoteSocket: Duplex, logger: RotatorLogger): void {
	const cleanup = () => {
		if (!clientSocket.destroyed) {
			clientSocket.destroy();
		}
		if (!remoteSocket.destroyed) {
			remoteSocket.destroy();
		}
	};
	const onSocketError = (side: 'client' | 'remote') => (error: Error) => {
		logger.warn('CONNECT tunnel socket error', { side, error: formatSafeError(error) });
		cleanup();
	};
	clientSocket.on('error', onSocketError('client'));
	remoteSocket.on('error', onSocketError('remote'));
	clientSocket.on('close', cleanup);
	remoteSocket.on('close', cleanup);
	clientSocket.pipe(remoteSocket);
	remoteSocket.pipe(clientSocket);
}

export function createRotatorProxyServer(options: RotatorProxyServerOptions = {}): RotatorProxyServer {
	const bindHost = options.host ?? '127.0.0.1';
	const configuredPort = options.port ?? 0;
	const allowDirectWhenEmpty = options.allowDirectWhenEmpty ?? true;
	const allowPrivateTargets = options.allowPrivateTargets ?? false;
	const defaultRate = options.defaultRate ?? DEFAULT_RATE_POLICY;
	const hostRates = options.hostRates ?? new Map<string, RateLimitPolicy>();
	const rateLimitMode: RateLimitMode = options.rateLimitMode ?? 'wait';
	const maxWaitMs = options.maxWaitMs ?? 30_000;
	const backoff = options.backoff ?? DEFAULT_BACKOFF_POLICY;
	const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
	const clock = options.clock ?? systemClock;
	const sleep = options.sleep ?? systemSleep;
	const random: RandomFn = options.random ?? Math.random;
	const logger: RotatorLogger = options.logger ?? createStderrLogger();

	const ownsStore = options.rateLimitStore === undefined;
	const rateLimitStore = options.rateLimitStore ?? new InMemoryRateLimitStore({ clock });
	const pool = new UpstreamPool(options.upstreams ?? [], {
		clock,
		breaker: options.breaker,
	});
	const metrics = createRotatorMetrics({ meter: options.meter, pool });

	const proxyAgents = new Map<string, ProxyAgent>();
	let directAgent: Agent | undefined;
	let boundPort = configuredPort;

	function getDispatcher(upstream: UpstreamHandle | undefined): Dispatcher {
		if (!upstream) {
			if (!directAgent) {
				directAgent = new Agent({
					connectTimeout: requestTimeoutMs,
					headersTimeout: requestTimeoutMs,
					bodyTimeout: requestTimeoutMs,
				});
			}
			return directAgent;
		}
		let agent = proxyAgents.get(upstream.id);
		if (!agent) {
			agent = new ProxyAgent({
				uri: upstream.url,
				connectTimeout: requestTimeoutMs,
				headersTimeout: requestTimeoutMs,
				bodyTimeout: requestTimeoutMs,
			});
			proxyAgents.set(upstream.id, agent);
		}
		return agent;
	}

	function resolvePolicy(bucketKey: string, hostname: string): RateLimitPolicy {
		return hostRates.get(bucketKey) ?? hostRates.get(hostname) ?? defaultRate;
	}

	async function acquireRateLimitSlot(
		target: ParsedTarget,
		signal: AbortSignal,
		throttleState: { recorded: boolean },
	): Promise<{ allowed: true } | { allowed: false; retryAfterMs: number }> {
		const policy = resolvePolicy(target.bucketKey, target.host);
		let waitedMs = 0;

		for (;;) {
			if (signal.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
			}

			const decision = await rateLimitStore.checkAndConsume(target.bucketKey, policy, clock.now());
			if (decision.allowed) {
				return { allowed: true };
			}

			if (!throttleState.recorded) {
				throttleState.recorded = true;
				metrics.recordThrottled({
					serverAddress: target.host,
					serverPort: target.port,
					reason: decision.reason === 'host_paused' ? 'host_paused' : 'rate_limit',
				});
			}

			if (rateLimitMode === 'reject' || waitedMs + decision.retryAfterMs > maxWaitMs) {
				return { allowed: false, retryAfterMs: decision.retryAfterMs };
			}

			await sleep(decision.retryAfterMs, signal);
			waitedMs += decision.retryAfterMs;
		}
	}

	async function handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const rawUrl = req.url ?? '';

		if (rawUrl === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
			const body = JSON.stringify({
				status: 'ok',
				upstreams: pool.getSnapshots(),
			});
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(req.method === 'HEAD' ? undefined : body);
			return;
		}

		let targetUrl: URL;
		try {
			targetUrl = new URL(rawUrl);
		} catch {
			metrics.recordRequest({
				serverAddress: 'unknown',
				upstream: 'none',
				outcome: 'bad_request',
				statusCode: 400,
			});
			res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('Forward proxy requires an absolute-form HTTP(S) target URL');
			return;
		}

		if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
			metrics.recordRequest({
				serverAddress: normalizeHost(targetUrl.hostname) || 'unknown',
				upstream: 'none',
				outcome: 'bad_request',
				statusCode: 400,
			});
			res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
			res.end(`Unsupported target protocol: ${targetUrl.protocol}`);
			return;
		}

		const target = parseHttpTarget(targetUrl);
		const policyResult = checkDestinationPolicy(target.host, allowPrivateTargets);
		if (!policyResult.allowed) {
			metrics.recordRequest({
				serverAddress: target.host,
				serverPort: target.port,
				upstream: 'none',
				outcome: 'forbidden',
				statusCode: 403,
			});
			const problem = buildProblemJson(403, 'Forbidden destination', policyResult.reason);
			res.writeHead(403, {
				'content-type': 'application/problem+json; charset=utf-8',
				'content-length': Buffer.byteLength(problem),
			});
			res.end(req.method === 'HEAD' ? undefined : problem);
			return;
		}

		const abortController = new AbortController();
		res.once('close', () => {
			if (!res.writableEnded) {
				abortController.abort(new Error('Client closed connection'));
			}
		});

		let bodyBuffer: Buffer | undefined;
		try {
			bodyBuffer = await readRequestBody(req);
		} catch (error) {
			logger.warn('Failed to read HTTP request body', {
				serverAddress: target.host,
				serverPort: target.port,
				error: formatSafeError(error),
			});
			if (!res.headersSent) {
				res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
				res.end(formatSafeError(error) || 'Payload too large');
			}
			return;
		}

		const method = (req.method ?? 'GET').toUpperCase();
		const outboundHeaders = filterHeaders(req.headers, true);
		let retryAttempt = 0;
		let needsRateLimitSlot = true;
		const throttleState = { recorded: false };
		const triedUpstreams = new Set<string>();

		try {
			for (;;) {
				if (needsRateLimitSlot) {
					const slot = await acquireRateLimitSlot(target, abortController.signal, throttleState);
					if (!slot.allowed) {
						metrics.recordRequest({
							serverAddress: target.host,
							serverPort: target.port,
							upstream: 'none',
							outcome: 'throttled',
							statusCode: 429,
						});
						res.writeHead(429, {
							'content-type': 'text/plain; charset=utf-8',
							'retry-after': String(Math.max(1, Math.ceil(slot.retryAfterMs / 1_000))),
						});
						res.end('Rate limit exceeded');
						return;
					}
					needsRateLimitSlot = false;
				}

				let upstream: UpstreamHandle | undefined;
				let acquisitionToken: number | undefined;
				let upstreamLabel = 'direct';

				if (pool.size > 0) {
					const acquired = pool.acquire(triedUpstreams);
					if (!acquired) {
						const hasTried = triedUpstreams.size > 0;
						const statusCode = hasTried ? 502 : 503;
						metrics.recordRequest({
							serverAddress: target.host,
							serverPort: target.port,
							upstream: 'none',
							outcome: hasTried ? 'upstream_error' : 'no_upstream',
							statusCode,
						});
						res.writeHead(statusCode, { 'content-type': 'text/plain; charset=utf-8' });
						res.end(hasTried ? 'All eligible upstreams failed' : 'No healthy upstream available');
						return;
					}
					upstream = acquired.upstream;
					acquisitionToken = acquired.token;
					upstreamLabel = upstream.id;
					if (acquired.rotated) {
						metrics.recordRotation(upstream.id);
					}
				} else if (!allowDirectWhenEmpty) {
					metrics.recordRequest({
						serverAddress: target.host,
						serverPort: target.port,
						upstream: 'none',
						outcome: 'no_upstream',
						statusCode: 503,
					});
					res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
					res.end('No upstream proxies configured and direct egress is disabled');
					return;
				}

				const dispatcher = getDispatcher(upstream);
				let response: Dispatcher.ResponseData;
				try {
					response = await undiciRequest(targetUrl, {
						method,
						headers: outboundHeaders,
						body: bodyBuffer,
						dispatcher,
						signal: abortController.signal,
					});
				} catch (error) {
					if (abortController.signal.aborted) {
						if (upstream) {
							pool.releaseProbe(upstream.id, acquisitionToken);
						}
						return;
					}

					if (upstream) {
						const tunnelStatus = extractUndiciTunnelStatusCode(error);
						if (tunnelStatus !== undefined && tunnelStatus !== 407) {
							logger.warn('Upstream HTTP tunnel rejected target', {
								upstream: upstream.id,
								serverAddress: target.host,
								serverPort: target.port,
								statusCode: tunnelStatus,
								error: formatSafeError(error),
							});
							pool.releaseProbe(upstream.id, acquisitionToken);
							metrics.recordRequest({
								serverAddress: target.host,
								serverPort: target.port,
								upstream: upstream.id,
								outcome: 'target_error',
								statusCode: tunnelStatus,
							});
							res.writeHead(tunnelStatus, { 'content-type': 'text/plain; charset=utf-8' });
							res.end(http.STATUS_CODES[tunnelStatus] ?? 'Target rejected');
							return;
						}

						logger.warn('Upstream HTTP request failed', {
							upstream: upstream.id,
							serverAddress: target.host,
							serverPort: target.port,
							error: formatSafeError(error),
						});
						pool.recordFailure(upstream.id, acquisitionToken);
						triedUpstreams.add(upstream.id);
						continue;
					}

					logger.warn('Direct HTTP request failed', {
						serverAddress: target.host,
						serverPort: target.port,
						error: formatSafeError(error),
					});
					metrics.recordRequest({
						serverAddress: target.host,
						serverPort: target.port,
						upstream: upstreamLabel,
						outcome: 'upstream_error',
						statusCode: 502,
					});
					res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
					res.end('Bad gateway');
					return;
				}

				if (upstream && response.statusCode === 407) {
					logger.warn('Upstream returned 407 Proxy Authentication Required', {
						upstream: upstream.id,
						serverAddress: target.host,
						serverPort: target.port,
					});
					await response.body.dump().catch((dumpError: unknown) => {
						logger.warn('Failed to drain 407 upstream body', {
							upstream: upstream.id,
							error: formatSafeError(dumpError),
						});
					});
					pool.recordFailure(upstream.id, acquisitionToken);
					triedUpstreams.add(upstream.id);
					continue;
				}

				if (upstream) {
					pool.recordSuccess(upstream.id, acquisitionToken);
				}

				if (response.statusCode === 429 || response.statusCode === 503) {
					const retryAfterHeader = readSingleHeader(response.headers['retry-after']);
					const decision = computeBackoffDelay({
						retryAfterHeader,
						attempt: retryAttempt,
						now: new Date(clock.now()),
						policy: backoff,
						random,
					});

					if (decision.shouldPauseHost && decision.delayMs > 0) {
						await rateLimitStore.pause(target.bucketKey, decision.delayMs, clock.now());
					}

					if (IDEMPOTENT_METHODS.has(method) && retryAttempt < backoff.maxAttempts) {
						await response.body.dump();
						retryAttempt += 1;
						triedUpstreams.clear();
						needsRateLimitSlot = true;
						await sleep(decision.delayMs, abortController.signal);
						continue;
					}
				}

				const responseHeaders = filterHeaders(response.headers as Record<string, string | string[] | undefined>, false);
				metrics.recordRequest({
					serverAddress: target.host,
					serverPort: target.port,
					upstream: upstreamLabel,
					outcome: response.statusCode >= 400 ? 'target_error' : 'ok',
					statusCode: response.statusCode,
				});

				res.writeHead(response.statusCode, responseHeaders);
				if (method === 'HEAD') {
					await response.body.dump();
					res.end();
					return;
				}
				try {
					for await (const chunk of response.body) {
						if (res.destroyed) {
							break;
						}
						res.write(chunk);
					}
					if (!res.writableEnded && !res.destroyed) {
						res.end();
					}
				} catch (streamError) {
					if (!abortController.signal.aborted) {
						logger.warn('Response body stream failed after headers were sent', {
							upstream: upstreamLabel,
							serverAddress: target.host,
							serverPort: target.port,
							error: formatSafeError(streamError),
						});
					}
					if (!res.destroyed) {
						res.destroy(streamError instanceof Error ? streamError : new Error(String(streamError)));
					}
				}
				return;
			}
		} catch (error) {
			if (!abortController.signal.aborted) {
				logger.warn('HTTP proxy forwarding failed', {
					serverAddress: target.host,
					serverPort: target.port,
					error: formatSafeError(error),
				});
			}
			if (res.headersSent) {
				if (!res.writableEnded && !res.destroyed) {
					res.destroy(error instanceof Error ? error : new Error(String(error)));
				}
			} else if (!abortController.signal.aborted) {
				res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
				res.end('Proxy forwarding failed');
			}
		}
	}

	async function openConnectViaUpstream(
		upstream: UpstreamHandle,
		targetHost: string,
		targetPort: number,
		signal: AbortSignal,
	): Promise<UpstreamConnectResult> {
		const upstreamUrl = new URL(upstream.url);
		const isHttps = upstreamUrl.protocol === 'https:';
		const requestFn = isHttps ? https.request : http.request;
		const defaultPort = isHttps ? 443 : 80;
		const proxyAuth = buildProxyAuthHeader(upstreamUrl);
		const authority = formatAuthority(targetHost, targetPort);
		const headers: http.OutgoingHttpHeaders = {
			host: authority,
		};
		if (proxyAuth) {
			headers['proxy-authorization'] = proxyAuth;
		}

		return new Promise<UpstreamConnectResult>((resolve, reject) => {
			if (signal.aborted) {
				reject(new Error('Aborted'));
				return;
			}
			const proxyReq = requestFn({
				hostname: upstreamUrl.hostname,
				port: upstreamUrl.port ? Number(upstreamUrl.port) : defaultPort,
				method: 'CONNECT',
				path: authority,
				headers,
				timeout: requestTimeoutMs,
			});

			const onAbort = () => {
				proxyReq.destroy(new Error('Client closed connection'));
				proxyReq.socket?.destroy();
			};
			signal.addEventListener('abort', onAbort, { once: true });

			proxyReq.on('connect', (proxyRes, proxySocket, proxyHead) => {
				signal.removeEventListener('abort', onAbort);
				if (signal.aborted) {
					proxySocket.destroy();
					reject(new Error('Aborted'));
					return;
				}
				const statusCode = proxyRes.statusCode ?? 0;
				if (statusCode === 200) {
					resolve({ ok: true, socket: proxySocket, head: proxyHead });
					return;
				}
				proxySocket.destroy();
				if (statusCode === 407) {
					resolve({ ok: false, kind: 'proxy_auth', statusCode: 407, headers: proxyRes.headers });
					return;
				}
				resolve({
					ok: false,
					kind: 'target_status',
					statusCode,
					statusMessage: proxyRes.statusMessage || http.STATUS_CODES[statusCode] || 'Bad Gateway',
					headers: proxyRes.headers,
				});
			});
			proxyReq.on('timeout', () => {
				signal.removeEventListener('abort', onAbort);
				proxyReq.destroy(new Error('Upstream CONNECT timed out'));
			});
			proxyReq.on('error', (error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			});
			proxyReq.end();
		});
	}

	async function openDirectSocket(targetHost: string, targetPort: number, signal: AbortSignal): Promise<net.Socket> {
		return new Promise<net.Socket>((resolve, reject) => {
			if (signal.aborted) {
				reject(new Error('Aborted'));
				return;
			}
			const socket = net.connect({ host: targetHost, port: targetPort });
			const onAbort = () => socket.destroy(new Error('Client closed connection'));
			signal.addEventListener('abort', onAbort, { once: true });
			socket.setTimeout(requestTimeoutMs, () => {
				socket.destroy(new Error('Direct CONNECT timed out'));
			});
			socket.once('connect', () => {
				signal.removeEventListener('abort', onAbort);
				socket.setTimeout(0);
				if (signal.aborted) {
					socket.destroy();
					reject(new Error('Aborted'));
					return;
				}
				resolve(socket);
			});
			socket.once('error', (error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			});
		});
	}

	async function handleConnect(req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
		const abortController = new AbortController();
		const onEarlyClientError = (error: Error) => {
			logger.warn('CONNECT client socket error before tunnel established', {
				target: req.url ?? 'unknown',
				error: formatSafeError(error),
			});
			abortController.abort(error);
			if (!clientSocket.destroyed) {
				clientSocket.destroy();
			}
		};
		const onEarlyClientEnd = () => {
			abortController.abort(new Error('Client ended CONNECT before tunnel established'));
			if (!clientSocket.destroyed) {
				clientSocket.destroy();
			}
		};
		clientSocket.on('error', onEarlyClientError);
		clientSocket.once('end', onEarlyClientEnd);
		clientSocket.once('close', () => {
			abortController.abort(new Error('Client closed tunnel'));
		});

		const target = parseConnectTarget(req.url);
		if (!target) {
			metrics.recordRequest({
				serverAddress: 'unknown',
				upstream: 'none',
				outcome: 'bad_request',
				statusCode: 400,
			});
			if (!clientSocket.destroyed) {
				clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
			}
			return;
		}

		const policyResult = checkDestinationPolicy(target.host, allowPrivateTargets);
		if (!policyResult.allowed) {
			metrics.recordRequest({
				serverAddress: target.host,
				serverPort: target.port,
				upstream: 'none',
				outcome: 'forbidden',
				statusCode: 403,
			});
			if (!clientSocket.destroyed) {
				const problem = buildProblemJson(403, 'Forbidden destination', policyResult.reason);
				const length = Buffer.byteLength(problem);
				clientSocket.end(
					`HTTP/1.1 403 Forbidden\r\nContent-Type: application/problem+json; charset=utf-8\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${problem}`,
				);
			}
			return;
		}

		const throttleState = { recorded: false };

		try {
			const slot = await acquireRateLimitSlot(target, abortController.signal, throttleState);
			if (!slot.allowed) {
				metrics.recordRequest({
					serverAddress: target.host,
					serverPort: target.port,
					upstream: 'none',
					outcome: 'throttled',
					statusCode: 429,
				});
				const retrySeconds = Math.max(1, Math.ceil(slot.retryAfterMs / 1_000));
				if (!clientSocket.destroyed) {
					clientSocket.end(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${retrySeconds}\r\n\r\n`);
				}
				return;
			}

			if (pool.size === 0) {
				if (!allowDirectWhenEmpty) {
					metrics.recordRequest({
						serverAddress: target.host,
						serverPort: target.port,
						upstream: 'none',
						outcome: 'no_upstream',
						statusCode: 503,
					});
					if (!clientSocket.destroyed) {
						clientSocket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
					}
					return;
				}

				const targetSocket = await openDirectSocket(target.host, target.port, abortController.signal);
				if (abortController.signal.aborted || clientSocket.destroyed) {
					targetSocket.destroy();
					return;
				}
				metrics.recordRequest({
					serverAddress: target.host,
					serverPort: target.port,
					upstream: 'direct',
					outcome: 'ok',
					statusCode: 200,
				});
				clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				if (head.length > 0) {
					targetSocket.write(head);
				}
				clientSocket.off('error', onEarlyClientError);
				clientSocket.off('end', onEarlyClientEnd);
				pipeSockets(clientSocket, targetSocket, logger);
				return;
			}

			const triedUpstreams = new Set<string>();
			for (;;) {
				const acquired = pool.acquire(triedUpstreams);
				if (!acquired) {
					const hasTried = triedUpstreams.size > 0;
					const statusCode = hasTried ? 502 : 503;
					metrics.recordRequest({
						serverAddress: target.host,
						serverPort: target.port,
						upstream: 'none',
						outcome: hasTried ? 'upstream_error' : 'no_upstream',
						statusCode,
					});
					if (!clientSocket.destroyed) {
						clientSocket.end(
							hasTried ? 'HTTP/1.1 502 Bad Gateway\r\n\r\n' : 'HTTP/1.1 503 Service Unavailable\r\n\r\n',
						);
					}
					return;
				}
				if (acquired.rotated) {
					metrics.recordRotation(acquired.upstream.id);
				}

				try {
					const result = await openConnectViaUpstream(
						acquired.upstream,
						target.host,
						target.port,
						abortController.signal,
					);

					if (!result.ok) {
						if (result.kind === 'proxy_auth') {
							logger.warn('Upstream CONNECT returned 407 Proxy Authentication Required', {
								upstream: acquired.upstream.id,
								serverAddress: target.host,
								serverPort: target.port,
							});
							pool.recordFailure(acquired.upstream.id, acquired.token);
							triedUpstreams.add(acquired.upstream.id);
							continue;
						}

						// Target-level non-200 response from the upstream proxy does not trip the upstream breaker.
						pool.releaseProbe(acquired.upstream.id, acquired.token);

						let retryAfterLine = '';
						if (result.statusCode === 429 || result.statusCode === 503) {
							const retryAfterHeader = readSingleHeader(result.headers['retry-after']);
							const decision = computeBackoffDelay({
								retryAfterHeader,
								attempt: 0,
								now: new Date(clock.now()),
								policy: backoff,
								random,
							});
							if (decision.shouldPauseHost && decision.delayMs > 0) {
								await rateLimitStore.pause(target.bucketKey, decision.delayMs, clock.now());
							}
							if (retryAfterHeader) {
								retryAfterLine = `Retry-After: ${retryAfterHeader}\r\n`;
							}
						}

						metrics.recordRequest({
							serverAddress: target.host,
							serverPort: target.port,
							upstream: acquired.upstream.id,
							outcome: 'target_error',
							statusCode: result.statusCode,
						});
						if (!clientSocket.destroyed) {
							clientSocket.end(`HTTP/1.1 ${result.statusCode} ${result.statusMessage}\r\n${retryAfterLine}\r\n`);
						}
						return;
					}

					if (abortController.signal.aborted || clientSocket.destroyed) {
						result.socket.destroy();
						pool.releaseProbe(acquired.upstream.id, acquired.token);
						return;
					}

					pool.recordSuccess(acquired.upstream.id, acquired.token);
					metrics.recordRequest({
						serverAddress: target.host,
						serverPort: target.port,
						upstream: acquired.upstream.id,
						outcome: 'ok',
						statusCode: 200,
					});
					clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
					if (result.head.length > 0) {
						clientSocket.write(result.head);
					}
					if (head.length > 0) {
						result.socket.write(head);
					}
					clientSocket.off('error', onEarlyClientError);
					clientSocket.off('end', onEarlyClientEnd);
					pipeSockets(clientSocket, result.socket, logger);
					return;
				} catch (error) {
					if (abortController.signal.aborted) {
						pool.releaseProbe(acquired.upstream.id, acquired.token);
						return;
					}
					logger.warn('Upstream CONNECT transport error', {
						upstream: acquired.upstream.id,
						serverAddress: target.host,
						serverPort: target.port,
						error: formatSafeError(error),
					});
					pool.recordFailure(acquired.upstream.id, acquired.token);
					triedUpstreams.add(acquired.upstream.id);
				}
			}
		} catch (error) {
			if (!abortController.signal.aborted) {
				logger.warn('CONNECT handler failed', {
					serverAddress: target.host,
					serverPort: target.port,
					error: formatSafeError(error),
				});
			}
			if (!clientSocket.destroyed) {
				clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
			}
		}
	}

	const server = http.createServer((req, res) => {
		void handleHttpRequest(req, res);
	});
	server.on('connect', (req, clientSocket, head) => {
		void handleConnect(req, clientSocket, head);
	});

	return {
		server,
		pool,
		rateLimitStore,
		metrics,
		get host() {
			return bindHost;
		},
		get port() {
			return boundPort;
		},
		get url() {
			return `http://${bindHost}:${boundPort}`;
		},
		listen() {
			return new Promise<AddressInfo>((resolve, reject) => {
				server.once('error', reject);
				server.listen(configuredPort, bindHost, () => {
					server.off('error', reject);
					const addr = server.address() as AddressInfo;
					boundPort = addr.port;
					resolve(addr);
				});
			});
		},
		async close() {
			metrics.dispose();
			await new Promise<void>((resolve) => {
				if (!server.listening) {
					resolve();
					return;
				}
				server.closeAllConnections();
				server.close(() => resolve());
			});
			const closes: Array<Promise<void>> = [];
			for (const agent of proxyAgents.values()) {
				closes.push(agent.close());
			}
			proxyAgents.clear();
			if (directAgent) {
				closes.push(directAgent.close());
				directAgent = undefined;
			}
			if (ownsStore) {
				closes.push(rateLimitStore.close());
			}
			await Promise.allSettled(closes);
		},
	};
}
