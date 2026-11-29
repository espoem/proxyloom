import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Meter } from '@opentelemetry/api';
import * as z from 'zod/mini';
import { Agent, Pool, ProxyAgent, request as undiciRequest, type Dispatcher } from 'undici';
import { computeBackoffDelay, DEFAULT_BACKOFF_POLICY, type BackoffPolicy } from './backoff.js';
import type { CircuitBreakerOptions } from './circuit-breaker.js';
import { systemClock, systemSleep, type Clock, type RandomFn, type SleepFn } from './clock.js';
import type { RateLimitMode } from './config.js';
import {
	checkDestinationPolicy,
	checkResolvedAddresses,
	formatAuthority,
	normalizeHost,
} from './destination-policy.js';
import { createStderrLogger, formatSafeError, type RotatorLogger } from './logger.js';
import { createRotatorMetrics, type RotatorMetrics } from './metrics.js';
import { InMemoryRateLimitStore } from './rate-limit/memory-store.js';
import type { RateLimitPolicy, RateLimitStore } from './rate-limit/store.js';
import { portSchema } from './validation.js';
import { UpstreamPool, type UpstreamAcquisition, type UpstreamHandle } from './upstream-pool.js';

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

async function defaultHostResolver(hostname: string): Promise<readonly string[]> {
	const results = await dns.lookup(hostname, { all: true, verbatim: true });
	return results.map((result) => result.address);
}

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
	/** Resolves a host name to its addresses; defaults to `dns.lookup(host, { all: true })`. */
	readonly resolveHost?: HostResolver;
}

export type HostResolver = (hostname: string) => Promise<readonly string[]>;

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

/** The rate-limit bucket is the host alone: `port` only labels metrics and the CONNECT authority. */
interface ParsedTarget {
	readonly host: string;
	readonly port: number;
}

type ResolvedTarget =
	| { readonly allowed: true; readonly addresses: readonly string[] }
	| { readonly allowed: false; readonly reason: string };

class ForbiddenDestinationError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = 'ForbiddenDestinationError';
	}
}

function findForbiddenDestination(error: unknown): ForbiddenDestinationError | undefined {
	for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
		if (current instanceof ForbiddenDestinationError) {
			return current;
		}
		current = current.cause;
	}
	return undefined;
}

type UpstreamConnectResult =
	| { readonly ok: true; readonly socket: Duplex; readonly head: Buffer }
	| { readonly ok: false; readonly kind: 'proxy_auth' }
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

const connectPortSchema = z.pipe(z.pipe(z.string().check(z.regex(/^\d+$/)), z.transform(Number)), portSchema);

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
	const parsedPort = z.safeParse(connectPortSchema, portStr);
	if (!rawHost || !parsedPort.success) {
		return undefined;
	}
	const port = parsedPort.data;
	const host = normalizeHost(rawHost);
	if (!host) {
		return undefined;
	}
	return { host, port };
}

/** `url` with its host replaced by the already-checked address; the caller keeps the name in `Host`. */
function withPinnedHost(url: URL, address: string): URL {
	const pinned = new URL(url.href);
	pinned.hostname = net.isIPv6(address) ? `[${address}]` : address;
	return pinned;
}

function parseHttpTarget(targetUrl: URL): ParsedTarget {
	const defaultPort = targetUrl.protocol === 'https:' ? 443 : 80;
	const port = targetUrl.port ? Number(targetUrl.port) : defaultPort;
	const host = normalizeHost(targetUrl.hostname);
	return { host, port };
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

/** A `net.connect` lookup that answers with the already-checked addresses instead of resolving the name again. */
function pinnedLookup(addresses: readonly string[]): net.LookupFunction {
	return (_hostname, lookupOptions, callback) => {
		const entries = addresses.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
		if (lookupOptions.all) {
			callback(null, entries);
			return;
		}
		const first = entries[0];
		if (!first) {
			callback(new Error('No resolved address'), '', 4);
			return;
		}
		callback(null, first.address, first.family);
	};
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
	const resolveHost: HostResolver = options.resolveHost ?? defaultHostResolver;

	const ownsStore = options.rateLimitStore === undefined;
	const rateLimitStore = options.rateLimitStore ?? new InMemoryRateLimitStore({ clock });
	const pool = new UpstreamPool(options.upstreams ?? [], {
		clock,
		breaker: options.breaker,
	});
	const metrics = createRotatorMetrics({ meter: options.meter, pool });

	const proxyAgents = new Map<string, ProxyAgent>();
	/** Absolute-form relay pools for plain-HTTP targets; unlike `ProxyAgent` they surface the upstream's 407 reply. */
	const relayPools = new Map<string, Pool>();
	/** Client, tunnel and upstream sockets detached from the HTTP server; `close()` destroys them. */
	const openSockets = new Set<Duplex>();
	let directAgent: Agent | undefined;
	let boundPort = configuredPort;

	function trackSocket(socket: Duplex): void {
		openSockets.add(socket);
		socket.once('close', () => openSockets.delete(socket));
	}

	/**
	 * Resolves `host` once and applies the destination policy to every returned address. Callers connect to
	 * the returned addresses (not the name) so a second DNS answer cannot swap the checked one.
	 */
	async function resolveTarget(host: string): Promise<ResolvedTarget> {
		const addresses = net.isIP(host) ? [host] : await resolveHost(host);
		const verdict = checkResolvedAddresses(addresses, allowPrivateTargets);
		return verdict.allowed ? { allowed: true, addresses } : verdict;
	}

	/** Resolves, checks and pins in one callback so the connect uses exactly the checked answer. */
	const checkedDirectLookup: net.LookupFunction = (hostname, lookupOptions, callback) => {
		resolveTarget(hostname).then(
			(resolved) => {
				if (!resolved.allowed) {
					callback(new ForbiddenDestinationError(resolved.reason), '', 4);
					return;
				}
				pinnedLookup(resolved.addresses)(hostname, lookupOptions, callback);
			},
			(error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), '', 4),
		);
	};

	function getRelayPool(upstream: UpstreamHandle): Pool {
		let relayPool = relayPools.get(upstream.id);
		if (!relayPool) {
			relayPool = new Pool(new URL(upstream.url).origin, {
				connect: { timeout: requestTimeoutMs },
				headersTimeout: requestTimeoutMs,
				bodyTimeout: requestTimeoutMs,
			});
			relayPools.set(upstream.id, relayPool);
		}
		return relayPool;
	}

	/**
	 * Sends a plain-HTTP request through an upstream proxy in absolute form. undici's `ProxyAgent` rewrites
	 * every 407 into an error, which would hide whether `Proxy-Authenticate` was present; this keeps the reply.
	 */
	function relayThroughUpstream(
		upstream: UpstreamHandle,
		requestUrl: URL,
		hostHeader: string,
		method: string,
		headers: http.OutgoingHttpHeaders,
		body: Buffer | undefined,
		signal: AbortSignal,
	): Promise<Dispatcher.ResponseData> {
		const relayHeaders: Record<string, string | string[]> = {};
		for (const [name, value] of Object.entries(headers)) {
			if (value !== undefined && name.toLowerCase() !== 'host') {
				relayHeaders[name] = Array.isArray(value) ? value : String(value);
			}
		}
		relayHeaders['host'] = hostHeader;
		const proxyAuth = buildProxyAuthHeader(new URL(upstream.url));
		if (proxyAuth) {
			relayHeaders['proxy-authorization'] = proxyAuth;
		}
		return getRelayPool(upstream).request({ path: requestUrl.href, method, headers: relayHeaders, body, signal });
	}

	function getDispatcher(lease: UpstreamAcquisition | undefined): Dispatcher {
		if (!lease) {
			if (!directAgent) {
				directAgent = new Agent({
					connectTimeout: requestTimeoutMs,
					headersTimeout: requestTimeoutMs,
					bodyTimeout: requestTimeoutMs,
					connect: { lookup: checkedDirectLookup },
				});
			}
			return directAgent;
		}
		const upstream = lease.upstream;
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

	async function pauseHost(host: string, durationMs: number): Promise<void> {
		try {
			await rateLimitStore.pause(host, durationMs, clock.now());
		} catch (error) {
			// A store outage is not an upstream failure: log and continue with the response.
			logger.warn('Failed to pause host after Retry-After', {
				serverAddress: host,
				error: formatSafeError(error),
			});
		}
	}

	function refuseHttp(res: http.ServerResponse, req: http.IncomingMessage, target: ParsedTarget, reason: string): void {
		metrics.recordRequest({
			serverAddress: target.host,
			serverPort: target.port,
			upstream: 'none',
			outcome: 'forbidden',
			statusCode: 403,
		});
		const problem = buildProblemJson(403, 'Forbidden destination', reason);
		res.writeHead(403, {
			'content-type': 'application/problem+json; charset=utf-8',
			'content-length': Buffer.byteLength(problem),
		});
		res.end(req.method === 'HEAD' ? undefined : problem);
	}

	async function acquireRateLimitSlot(
		target: ParsedTarget,
		signal: AbortSignal,
		throttleState: { recorded: boolean },
	): Promise<{ allowed: true } | { allowed: false; retryAfterMs: number }> {
		const policy = hostRates.get(target.host) ?? defaultRate;
		let waitedMs = 0;

		for (;;) {
			if (signal.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
			}

			const decision = await rateLimitStore.checkAndConsume(target.host, policy, clock.now());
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

		// Client-supplied userinfo is dropped: it would reach the upstream's request line and logs.
		targetUrl.username = '';
		targetUrl.password = '';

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
			refuseHttp(res, req, target, policyResult.reason);
			return;
		}

		const abortController = new AbortController();
		res.once('close', () => {
			if (!res.writableEnded) {
				abortController.abort(new Error('Client closed connection'));
			}
		});

		// The checked address sent to an upstream proxy instead of the name, so it cannot resolve the name again.
		let pinnedAddress: string | undefined;
		if (pool.size > 0 && !allowPrivateTargets) {
			let resolved: ResolvedTarget;
			try {
				resolved = await resolveTarget(target.host);
			} catch (error) {
				logger.warn('Target resolution failed', {
					serverAddress: target.host,
					serverPort: target.port,
					error: formatSafeError(error),
				});
				res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
				res.end('Bad gateway');
				return;
			}
			if (!resolved.allowed) {
				refuseHttp(res, req, target, resolved.reason);
				return;
			}
			pinnedAddress = resolved.addresses[0];
		}
		const upstreamUrl = pinnedAddress ? withPinnedHost(targetUrl, pinnedAddress) : targetUrl;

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
				// The reason is logged above; the client gets a fixed text, never error internals.
				res.end('Payload too large');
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

				let lease: UpstreamAcquisition | undefined;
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
					lease = acquired;
					upstreamLabel = acquired.upstream.id;
					if (acquired.rotated) {
						metrics.recordRotation(acquired.upstream.id);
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

				let response: Dispatcher.ResponseData;
				try {
					response =
						lease && targetUrl.protocol === 'http:'
							? await relayThroughUpstream(
									lease.upstream,
									upstreamUrl,
									targetUrl.host,
									method,
									outboundHeaders,
									bodyBuffer,
									abortController.signal,
								)
							: await undiciRequest(lease ? upstreamUrl : targetUrl, {
									method,
									headers: lease ? { ...outboundHeaders, host: targetUrl.host } : outboundHeaders,
									body: bodyBuffer,
									dispatcher: getDispatcher(lease),
									signal: abortController.signal,
								});
				} catch (error) {
					if (abortController.signal.aborted) {
						if (lease) {
							pool.releaseProbe(lease.upstream.id, lease.token);
						}
						return;
					}

					const forbidden = findForbiddenDestination(error);
					if (forbidden) {
						refuseHttp(res, req, target, forbidden.reason);
						return;
					}

					if (lease) {
						const upstream = lease.upstream;
						const tunnelStatus = extractUndiciTunnelStatusCode(error);
						if (tunnelStatus !== undefined && tunnelStatus !== 407) {
							logger.warn('Upstream HTTP tunnel rejected target', {
								upstream: upstream.id,
								serverAddress: target.host,
								serverPort: target.port,
								statusCode: tunnelStatus,
								error: formatSafeError(error),
							});
							// Any CONNECT reply other than 407 proves the upstream proxy itself works.
							pool.recordSuccess(upstream.id, lease.token);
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
						pool.recordFailure(upstream.id, lease.token);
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

				// A 407 is the upstream proxy's own only when one is in use and the reply challenges with
				// `Proxy-Authenticate`; otherwise (including direct mode) it is the target's response.
				if (lease && response.statusCode === 407 && response.headers['proxy-authenticate'] !== undefined) {
					const upstream = lease.upstream;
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
					pool.recordFailure(upstream.id, lease.token);
					triedUpstreams.add(upstream.id);
					continue;
				}

				if (lease) {
					pool.recordSuccess(lease.upstream.id, lease.token);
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
						await pauseHost(target.host, decision.delayMs);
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
					// pipeline honours backpressure: a slow client pauses the upstream body instead of
					// letting the rotator buffer it, and ends `res` when the body completes.
					await pipeline(response.body, res);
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
					resolve({ ok: false, kind: 'proxy_auth' });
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

	async function openDirectSocket(
		targetHost: string,
		targetPort: number,
		addresses: readonly string[],
		signal: AbortSignal,
	): Promise<net.Socket> {
		return new Promise<net.Socket>((resolve, reject) => {
			if (signal.aborted) {
				reject(new Error('Aborted'));
				return;
			}
			const socket = net.connect({ host: targetHost, port: targetPort, lookup: pinnedLookup(addresses) });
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
		const target = parseConnectTarget(req.url);
		// Log only the parsed `host:port`; the raw request target is client-chosen text.
		const targetLabel = target ? formatAuthority(target.host, target.port) : 'invalid';
		trackSocket(clientSocket);
		const onEarlyClientError = (error: Error) => {
			logger.warn('CONNECT client socket error before tunnel established', {
				target: targetLabel,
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

		const refuseConnect = (reason: string): void => {
			metrics.recordRequest({
				serverAddress: target.host,
				serverPort: target.port,
				upstream: 'none',
				outcome: 'forbidden',
				statusCode: 403,
			});
			if (!clientSocket.destroyed) {
				const problem = buildProblemJson(403, 'Forbidden destination', reason);
				const length = Buffer.byteLength(problem);
				clientSocket.end(
					`HTTP/1.1 403 Forbidden\r\nContent-Type: application/problem+json; charset=utf-8\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${problem}`,
				);
			}
		};

		const policyResult = checkDestinationPolicy(target.host, allowPrivateTargets);
		if (!policyResult.allowed) {
			refuseConnect(policyResult.reason);
			return;
		}

		const throttleState = { recorded: false };

		try {
			// Direct egress connects to the checked addresses; an upstream proxy resolves the name itself, so
			// the policy is applied to what the name resolves to before the CONNECT is sent.
			const directEgress = pool.size === 0;
			let resolved: ResolvedTarget | undefined;
			if (directEgress ? allowDirectWhenEmpty : !allowPrivateTargets) {
				resolved = await resolveTarget(target.host);
				if (!resolved.allowed) {
					refuseConnect(resolved.reason);
					return;
				}
			}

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

				if (!resolved?.allowed) {
					throw new Error('Direct egress target was not resolved before connecting');
				}
				const targetSocket = await openDirectSocket(
					target.host,
					target.port,
					resolved.addresses,
					abortController.signal,
				);
				if (abortController.signal.aborted || clientSocket.destroyed) {
					targetSocket.destroy();
					return;
				}
				trackSocket(targetSocket);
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
						// The checked address, not the name: the upstream must not resolve the name again.
						!directEgress && resolved?.allowed ? (resolved.addresses[0] ?? target.host) : target.host,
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

						// A target-level reply (anything but 407) proves the upstream proxy works: it never trips the
						// breaker, and it closes a half-open one.
						pool.recordSuccess(acquired.upstream.id, acquired.token);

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
								await pauseHost(target.host, decision.delayMs);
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
					trackSocket(result.socket);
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
				// CONNECT sockets are detached from the HTTP server, so `server.close` would wait on them forever.
				for (const socket of openSockets) {
					socket.destroy();
				}
				server.close(() => resolve());
			});
			const closes: Array<Promise<void>> = [];
			for (const agent of proxyAgents.values()) {
				closes.push(agent.close());
			}
			proxyAgents.clear();
			for (const relayPool of relayPools.values()) {
				closes.push(relayPool.close());
			}
			relayPools.clear();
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
