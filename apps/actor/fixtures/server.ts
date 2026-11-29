// A static NRPZS look-alike for tests, compose and `apify run`. Node runs this file directly (type stripping), so it
// uses only erasable TypeScript and `node:` imports.
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'nrpzs');
const REQUEST_LOG_PATH = '/__requests';

export interface RecordedRequest {
	readonly path: string;
	readonly atMs: number;
	readonly headers: IncomingHttpHeaders;
}

export interface FixtureServer {
	readonly server: Server;
	/** `http://127.0.0.1:<port>` once listening. */
	readonly origin: string;
	readonly requests: readonly RecordedRequest[];
	close(): Promise<void>;
}

function contentTypeFor(file: string): string {
	return file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
}

/** Maps a request path to a file under the site root, refusing anything that escapes it. Directories serve their index.html. */
async function resolveFile(pathname: string): Promise<string | undefined> {
	const candidate = normalize(join(SITE_ROOT, decodeURIComponent(pathname)));
	if (candidate !== SITE_ROOT && !candidate.startsWith(SITE_ROOT + sep)) {
		return undefined;
	}
	const info = await stat(candidate).catch(() => undefined);
	if (info?.isFile()) {
		return candidate;
	}
	if (info?.isDirectory()) {
		return join(candidate, 'index.html');
	}
	return undefined;
}

/**
 * Starts the fixture on `host:port` (port `0` picks a free one). With `recordRequests` it keeps every request in
 * `requests` and lists them as JSON at `/__requests`, so a test can see what the crawler asked for and when.
 */
export async function startFixtureServer(
	options: { host?: string; port?: number; recordRequests?: boolean } = {},
): Promise<FixtureServer> {
	const { host = '127.0.0.1', port = 0, recordRequests = false } = options;
	const requests: RecordedRequest[] = [];

	const server = createServer((req, res) => {
		void (async () => {
			let pathname: string;
			try {
				pathname = new URL(req.url ?? '/', 'http://fixture.invalid').pathname;
			} catch {
				res.writeHead(400).end('Bad request');
				return;
			}
			if (recordRequests && pathname === REQUEST_LOG_PATH) {
				res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(requests));
				return;
			}
			if (recordRequests) {
				requests.push({ path: pathname, atMs: performance.timeOrigin + performance.now(), headers: req.headers });
			}
			try {
				const file = await resolveFile(pathname);
				if (file === undefined) {
					res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
					return;
				}
				res.writeHead(200, { 'content-type': contentTypeFor(file) }).end(await readFile(file));
			} catch {
				res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
			}
		})();
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, host, resolve);
	});
	const address = server.address();
	const listeningPort = typeof address === 'object' && address !== null ? address.port : port;

	return {
		server,
		origin: `http://${host}:${listeningPort}`,
		requests,
		close() {
			return new Promise((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			});
		},
	};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const host = process.env['FIXTURE_HOST'] ?? '127.0.0.1';
	const port = Number(process.env['FIXTURE_PORT'] ?? '8080');
	const fixture = await startFixtureServer({
		host,
		port,
		recordRequests: process.env['FIXTURE_RECORD_REQUESTS'] === 'true',
	});
	process.stdout.write(`fixture listening on ${fixture.origin}\n`);
	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.once(signal, () => {
			void fixture.close().finally(() => process.exit(0));
		});
	}
}
