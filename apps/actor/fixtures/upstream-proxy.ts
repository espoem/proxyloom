import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const LOOPBACK_ADDRESS = '127.0.0.1';
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The target of an absolute-form proxy request, only when it is an http URL on this machine. */
function parseLoopbackTarget(
	requestUrl: string | undefined,
): { port: string; pathname: string; search: string } | undefined {
	try {
		const url = new URL(requestUrl ?? '');
		if (url.protocol !== 'http:' || !LOOPBACK_HOSTNAMES.has(url.hostname)) {
			return undefined;
		}
		return { port: url.port || '80', pathname: url.pathname, search: url.search };
	} catch {
		return undefined;
	}
}

export interface TestUpstream {
	/** `http://127.0.0.1:<port>` */
	readonly url: string;
	/** Absolute-form requests this proxy relayed. */
	readonly relayed: string[];
	/** The `Proxy-Authorization` header of each relayed request, `undefined` when absent. */
	readonly proxyAuthorizations: (string | undefined)[];
	close(): Promise<void>;
}

/**
 * A minimal plain-HTTP forward proxy standing in for one tinyproxy instance in the in-process seam test. Like
 * tinyproxy it adds a `Via` header, so the target can prove a request arrived through an upstream.
 */
export async function startTestUpstream(marker: string): Promise<TestUpstream> {
	const relayed: string[] = [];
	const proxyAuthorizations: (string | undefined)[] = [];
	const server: Server = createServer((clientRequest, clientResponse) => {
		const target = parseLoopbackTarget(clientRequest.url);
		if (target === undefined) {
			// Test helper only: it never relays beyond the machine, whatever the client asks for.
			clientResponse.writeHead(403).end();
			return;
		}
		relayed.push(target.pathname);
		proxyAuthorizations.push(clientRequest.headers['proxy-authorization']);
		// Like a real proxy, keep the proxy credentials from the target.
		const { 'proxy-authorization': _credentials, ...forwardedHeaders } = clientRequest.headers;
		// The host is a constant, so no request-controlled value picks where the request goes; only port and path pass on.
		const upstreamRequest = httpRequest(
			{
				host: LOOPBACK_ADDRESS,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method: clientRequest.method,
				headers: { ...forwardedHeaders, via: `1.1 ${marker}` },
			},
			(upstreamResponse) => {
				clientResponse.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
				upstreamResponse.pipe(clientResponse);
			},
		);
		upstreamRequest.on('error', () => {
			clientResponse.writeHead(502).end();
		});
		clientRequest.pipe(upstreamRequest);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		relayed,
		proxyAuthorizations,
		close() {
			return new Promise((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			});
		},
	};
}

// `node fixtures/upstream-proxy.ts` runs one proxy as a process (the cross-language trace seam test starts it).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const upstream = await startTestUpstream('standalone');
	process.stdout.write(`upstream listening on ${upstream.url}\n`);
	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.once(signal, () => {
			void upstream.close().finally(() => process.exit(0));
		});
	}
}
