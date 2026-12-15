import type { HttpResponseLike } from '@espoem/nrpzs-scraper';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const ACCEPT_HTML = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8';

export interface OriginRewrite {
	readonly fromOrigin: string;
	readonly toOrigin: string;
}

export interface RotatorTransportOptions {
	readonly proxyUrl: string;
	readonly userAgent: string;
	readonly maxBytes?: number;
	readonly originRewrite?: OriginRewrite;
}

export interface RotatorTransport {
	get(url: URL, signal?: AbortSignal): Promise<HttpResponseLike>;
}

function readBody(response: IncomingMessage, maxBytes: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		response.on('data', (chunk: Buffer) => {
			total += chunk.byteLength;
			if (total > maxBytes) {
				response.destroy(new Error(`Response exceeded ${maxBytes} bytes`));
				return;
			}
			chunks.push(chunk);
		});
		response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		response.on('error', reject);
	});
}

function rewriteLocation(location: string | undefined, rewrite: OriginRewrite | undefined): string | undefined {
	if (!location || !rewrite) return location;
	return location.startsWith(rewrite.toOrigin)
		? `${rewrite.fromOrigin}${location.slice(rewrite.toOrigin.length)}`
		: location;
}

function getHttpViaProxy(
	proxy: URL,
	target: URL,
	userAgent: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
): Promise<{ status: number; body: string; location?: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				host: proxy.hostname,
				port: proxy.port || 80,
				method: 'GET',
				path: target.toString(),
				headers: {
					host: target.host,
					'user-agent': userAgent,
					accept: ACCEPT_HTML,
				},
				signal,
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
				if (status >= 300 && status < 400) {
					res.resume();
					resolve({ status, body: '', ...(location ? { location } : {}) });
					return;
				}
				readBody(res, maxBytes).then((body) => resolve({ status, body, ...(location ? { location } : {}) }), reject);
			},
		);
		req.on('error', reject);
		req.end();
	});
}

function getHttpsViaConnect(
	proxy: URL,
	target: URL,
	userAgent: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
): Promise<{ status: number; body: string; location?: string }> {
	return new Promise((resolve, reject) => {
		const port = target.port || '443';
		const authority = `${target.hostname}:${port}`;
		const connectReq = httpRequest({
			host: proxy.hostname,
			port: proxy.port || 80,
			method: 'CONNECT',
			path: authority,
			headers: { host: authority },
			signal,
		});
		connectReq.on('error', reject);
		connectReq.on('connect', (connectRes, socket: Duplex) => {
			if ((connectRes.statusCode ?? 0) !== 200) {
				socket.destroy();
				resolve({ status: connectRes.statusCode ?? 502, body: '' });
				return;
			}
			const tlsReq = httpsRequest(
				{
					host: target.hostname,
					port: Number(port),
					agent: false,
					createConnection: () => tlsConnect({ socket, servername: target.hostname }),
					method: 'GET',
					path: `${target.pathname}${target.search}`,
					headers: {
						host: target.host,
						'user-agent': userAgent,
						accept: ACCEPT_HTML,
						connection: 'close',
					},
					signal,
				},
				(res) => {
					const status = res.statusCode ?? 0;
					const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
					if (status >= 300 && status < 400) {
						res.resume();
						resolve({ status, body: '', ...(location ? { location } : {}) });
						return;
					}
					readBody(res, maxBytes).then((body) => resolve({ status, body, ...(location ? { location } : {}) }), reject);
				},
			);
			tlsReq.on('error', reject);
			tlsReq.end();
		});
		connectReq.end();
	});
}

/**
 * Transport that routes every scraper GET request through the internal `@proxyloom/rotator` HTTP proxy.
 * When `originRewrite` is set (for local HTTP fixture runs), canonical HTTPS URLs passed to the scraper
 * are rewritten back to the fixture origin before hitting the proxy.
 */
export function createRotatorTransport(options: RotatorTransportOptions): RotatorTransport {
	const proxy = new URL(options.proxyUrl);
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	return {
		async get(url: URL, signal?: AbortSignal): Promise<HttpResponseLike> {
			const effective =
				options.originRewrite && url.origin === options.originRewrite.fromOrigin
					? new URL(`${url.pathname}${url.search}`, options.originRewrite.toOrigin)
					: url;
			const result =
				effective.protocol === 'https:'
					? await getHttpsViaConnect(proxy, effective, options.userAgent, maxBytes, signal)
					: await getHttpViaProxy(proxy, effective, options.userAgent, maxBytes, signal);
			const location = rewriteLocation(result.location, options.originRewrite);
			return {
				status: result.status,
				body: result.body,
				url: url.toString(),
				...(location ? { headers: { location } } : {}),
			};
		},
	};
}
