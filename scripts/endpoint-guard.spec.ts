import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { assertLocalEndpoint } from './endpoint-guard.ts';

describe('assertLocalEndpoint', () => {
	it('accepts localhost and 127.0.0.1 with a port', () => {
		for (const endpoint of ['http://localhost:4566', 'http://127.0.0.1:4566/', 'http://localhost:1']) {
			expect(() => assertLocalEndpoint(endpoint, false)).not.toThrow();
		}
	});

	it('refuses remote hosts and userinfo, path, scheme and look-alike bypasses', () => {
		for (const endpoint of [
			'https://cognito-idp.eu-north-1.amazonaws.com',
			'http://localhost@evil.example:4566',
			'http://localhost:4566@evil.example',
			'http://localhost.evil.example:4566',
			'http://evil.example/localhost:4566',
			'https://localhost:4566',
			'http://localhost:4566/path',
			'http://localhost',
			'http://[::1]:4566',
			'',
		]) {
			expect(() => assertLocalEndpoint(endpoint, false)).toThrow('AWS_ENDPOINT_URL must point at a local floci');
		}
	});

	it('lets an explicit opt-in use a remote endpoint', () => {
		expect(() => assertLocalEndpoint('https://cognito-idp.eu-north-1.amazonaws.com', true)).not.toThrow();
	});
});

/** The pattern the script tests its endpoint with, read from its text; bash itself judges every endpoint in one process. */
const bashVerdicts = (script: string, endpoints: readonly string[]): boolean[] => {
	const pattern = /=~ (\^http:\/\/\(localhost\|127\\\.0\\\.0\\\.1\)\S*?\$)/.exec(
		readFileSync(new URL(script, import.meta.url), 'utf8'),
	)?.[1];
	if (pattern === undefined) throw new Error(`${script} has no loopback pattern`);
	const out = execFileSync(
		'bash',
		[
			'-c',
			`for endpoint in "$@"; do if [[ "$endpoint" =~ ${pattern} ]]; then echo 1; else echo 0; fi; done`,
			'bash',
			...endpoints,
		],
		{ encoding: 'utf8' },
	);
	return out
		.trim()
		.split('\n')
		.map((verdict) => verdict === '1');
};
const tsAccepts = (endpoint: string): boolean => {
	try {
		assertLocalEndpoint(endpoint, false);
		return true;
	} catch {
		return false;
	}
};

/** aws-teardown-floci.sh: the port is optional and a trailing slash is refused. */
const teardownAccepts = (endpoint: string): boolean =>
	endpoint === 'http://localhost' || (tsAccepts(endpoint) && !endpoint.endsWith('/'));

describe('the bash copies of the loopback guard', () => {
	const HOSTILE = [
		'http://localhost:4566',
		'http://127.0.0.1:4566/',
		'http://localhost:1',
		'http://localhost',
		'http://localhost@evil.example:4566',
		'http://localhost:4566@evil.example',
		'http://localhost.evil.example:4566',
		'https://localhost:4566',
		'http://localhost:4566/path',
		'http://localhost:4566\n',
		'http://[::1]:4566',
		'',
	];
	it.each(['./bootstrap-ingest.sh', './floci-probe.sh'])(
		'%s accepts exactly what the TypeScript guard accepts',
		(script) => {
			const verdicts = bashVerdicts(script, HOSTILE);
			expect(HOSTILE.filter((endpoint, index) => verdicts[index] !== tsAccepts(endpoint))).toEqual([]);
		},
	);

	it('aws-teardown-floci.sh differs only by making the port optional and refusing a trailing slash', () => {
		const verdicts = bashVerdicts('./aws-teardown-floci.sh', HOSTILE);
		expect(HOSTILE.filter((endpoint, index) => verdicts[index] !== teardownAccepts(endpoint))).toEqual([]);
	});
});
