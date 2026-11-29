import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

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
		const target = new URL(clientRequest.url ?? '');
		relayed.push(target.pathname);
		proxyAuthorizations.push(clientRequest.headers['proxy-authorization']);
		// Like a real proxy, keep the proxy credentials from the target.
		const { 'proxy-authorization': _credentials, ...forwardedHeaders } = clientRequest.headers;
		const upstreamRequest = httpRequest(
			target,
			{ method: clientRequest.method, headers: { ...forwardedHeaders, via: `1.1 ${marker}` } },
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
