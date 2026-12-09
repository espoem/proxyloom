import { readFileSync } from 'node:fs';
import { parseHostRates } from '@proxyloom/rotator';
import { describe, expect, it } from 'vitest';
import { DEFAULT_HOST_RATES, DEFAULT_MAX_REQUESTS, parseActorInput } from './input.js';

// A per-district list of the live register: the only kind of NRPZS start URL the input accepts.
const NRPZS_LIST = 'https://nrpzs.uzis.cz/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&okres=CZ0642';

describe('parseActorInput', () => {
	it('fills defaults for the optional fields', () => {
		expect(parseActorInput({ startUrl: NRPZS_LIST })).toEqual({
			startUrl: NRPZS_LIST,
			maxRecords: 1_000,
			maxRequests: 50,
			hostRates: DEFAULT_HOST_RATES,
		});
	});

	it.each([
		['no okres', 'https://nrpzs.uzis.cz/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&q=ordinace'],
		['an empty okres', 'https://nrpzs.uzis.cz/index.php?okres='],
		['an unknown okres', 'https://nrpzs.uzis.cz/index.php?okres=CZ9999'],
		['the home page', 'https://nrpzs.uzis.cz/'],
		['a mixed-case host without okres', 'https://NRPZS.uzis.cz/index.php?kraj=CZ064'],
	])('refuses an NRPZS start URL with %s, whose records would lack region and district', (_name, startUrl) => {
		expect(() => parseActorInput({ startUrl })).toThrow(/per-district.*startUrl/s);
	});

	it('takes the okres of any listed district', () => {
		expect(parseActorInput({ startUrl: 'https://nrpzs.uzis.cz/index.php?okres=CZ020A' }).startUrl).toContain('CZ020A');
	});

	it.each(['nrpzs.uzis.cz=2/s', 'nrpzs.uzis.cz=61/m', 'nrpzs.uzis.cz=1/s,www.ema.europa.eu=3/s:burst=1'])(
		'refuses the rate %s, above one request per second, unless the operator allows it',
		(hostRates) => {
			expect(() => parseActorInput({ startUrl: NRPZS_LIST, hostRates })).toThrow(/allowFastHostRates.*hostRates/s);
			expect(parseActorInput({ startUrl: NRPZS_LIST, hostRates, allowFastHostRates: true }).hostRates).toBe(hostRates);
		},
	);

	it.each(['nrpzs.uzis.cz=1/s', 'nrpzs.uzis.cz=60/m', 'nrpzs.uzis.cz=1/m', 'nrpzs.uzis.cz=5/h:burst=3'])(
		'accepts the rate %s, at most one request per second',
		(hostRates) => {
			expect(parseActorInput({ startUrl: NRPZS_LIST, hostRates }).hostRates).toBe(hostRates);
		},
	);

	it('refuses a startUrl whose host has no rate, so the crawl is never unpaced', () => {
		expect(() => parseActorInput({ startUrl: 'http://fixture:8080/poskytovatele/' })).toThrow(/startUrl.*hostRates/s);
		expect(() => parseActorInput({ startUrl: NRPZS_LIST, hostRates: 'www.ema.europa.eu=10/m:burst=1' })).toThrow(
			/hostRates/,
		);
		expect(
			parseActorInput({ startUrl: 'http://fixture:8080/', hostRates: 'FIXTURE=5/s', allowFastHostRates: true })
				.hostRates,
		).toBe('FIXTURE=5/s');
	});

	it.each([
		['a missing startUrl', {}],
		['a file: URL', { startUrl: 'file:///etc/passwd' }],
		['a javascript: URL', { startUrl: 'javascript:alert(1)' }],
		['a non-URL', { startUrl: 'nrpzs' }],
		['a startUrl with a C0 control', { startUrl: 'https://nrpzs.uzis.cz/\u0001' }],
		['a startUrl with a C1 control', { startUrl: 'https://nrpzs.uzis.cz/\u0085' }],
		['a startUrl with a DEL', { startUrl: 'https://nrpzs.uzis.cz/\u007f' }],
		['a startUrl with a trailing newline', { startUrl: 'https://nrpzs.uzis.cz/\n' }],
		['a hostRates host with a control character', { startUrl: NRPZS_LIST, hostRates: 'nrpzs\u0001.uzis.cz=1/s' }],
		['maxRecords of zero', { startUrl: NRPZS_LIST, maxRecords: 0 }],
		['a fractional maxRecords', { startUrl: NRPZS_LIST, maxRecords: 1.5 }],
		['maxRecords above the cap', { startUrl: NRPZS_LIST, maxRecords: 100_001 }],
		['a hostRates entry without a rate', { startUrl: NRPZS_LIST, hostRates: 'nrpzs.uzis.cz' }],
		['a hostRates rate with an unknown unit', { startUrl: NRPZS_LIST, hostRates: 'nrpzs.uzis.cz=1/d' }],
		['a hostRates entry with a port', { startUrl: NRPZS_LIST, hostRates: 'nrpzs.uzis.cz:8443=1/s' }],
		['a hostRates value with a control character', { startUrl: NRPZS_LIST, hostRates: 'nrpzs.uzis.cz=1/s\u0001' }],
		['a non-string hostRates', { startUrl: NRPZS_LIST, hostRates: 5 }],
		['an overlong hostRates', { startUrl: NRPZS_LIST, hostRates: 'a'.repeat(501) }],
		['no input at all', undefined],
		['null input', null],
	])('rejects %s', (_name, raw) => {
		expect(() => parseActorInput(raw)).toThrow(RangeError);
	});

	describe('maxRequests', () => {
		const startUrl = NRPZS_LIST;

		it('defaults to 50 and is passed through', () => {
			expect(parseActorInput({ startUrl }).maxRequests).toBe(DEFAULT_MAX_REQUESTS);
			expect(parseActorInput({ startUrl, maxRequests: 6 }).maxRequests).toBe(6);
		});

		it.each([0, -1, 1.5, 1_000_001, '5', null])('refuses %j', (maxRequests) => {
			expect(() => parseActorInput({ startUrl, maxRequests })).toThrow(/maxRequests/);
		});
	});

	describe('emaEparUrls', () => {
		const startUrl = NRPZS_LIST;
		const eparUrls = ['https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic'];

		it('is passed through and needs no emaStartUrl', () => {
			expect(parseActorInput({ startUrl, emaEparUrls: eparUrls }).emaEparUrls).toEqual(eparUrls);
		});

		it.each([
			['an empty list', []],
			['a non-URL', ['not a url']],
			['two hosts', [...eparUrls, 'https://other.example/en/medicines/human/EPAR/x']],
			['the NRPZS host', ['https://nrpzs.uzis.cz/en/medicines/human/EPAR/x']],
		])('refuses %s', (_name, emaEparUrls) => {
			expect(() => parseActorInput({ startUrl, emaEparUrls })).toThrow(/Invalid Actor input/);
		});

		it('needs a rate for the EPAR host', () => {
			expect(() => parseActorInput({ startUrl, emaEparUrls: eparUrls, hostRates: 'nrpzs.uzis.cz=1/s' })).toThrow(
				/hostRates/,
			);
		});
	});

	describe('emaStartUrl', () => {
		const startUrl = NRPZS_LIST;
		const emaStartUrl = 'https://www.ema.europa.eu/en/medicines/human/EPAR';

		it('is optional and is left out of the result when absent', () => {
			expect(parseActorInput({ startUrl })).not.toHaveProperty('emaStartUrl');
		});

		it('is accepted with the default rates, which give EMA a limit of its own', () => {
			const input = parseActorInput({ startUrl, emaStartUrl });
			expect(input.emaStartUrl).toBe(emaStartUrl);
			expect(parseHostRates(input.hostRates).get('nrpzs.uzis.cz')).not.toEqual(
				parseHostRates(input.hostRates).get('www.ema.europa.eu'),
			);
		});

		it('is accepted with explicit rates that list its host, in any letter case', () => {
			expect(
				parseActorInput({ startUrl, emaStartUrl, hostRates: 'nrpzs.uzis.cz=1/s,WWW.EMA.EUROPA.EU=1/m' }).hostRates,
			).toBe('nrpzs.uzis.cz=1/s,WWW.EMA.EUROPA.EU=1/m');
		});

		it('is refused when the rates have no entry for its host, so EMA never runs at the default rate', () => {
			expect(() => parseActorInput({ startUrl, emaStartUrl, hostRates: 'nrpzs.uzis.cz=1/s' })).toThrow(
				/emaStartUrl.*hostRates/s,
			);
		});

		it.each([
			['the same URL', startUrl],
			['the same host with another path and port', 'https://NRPZS.uzis.cz:8443/en/medicines/'],
		])('is refused on the host of startUrl (%s), so each Source has a host of its own', (_label, sameHost) => {
			expect(() => parseActorInput({ startUrl, emaStartUrl: sameHost, hostRates: 'nrpzs.uzis.cz=1/s' })).toThrow(
				/another host.*emaStartUrl/s,
			);
		});

		it.each([
			['a file: URL', 'file:///etc/passwd'],
			['a javascript: URL', 'javascript:alert(1)'],
			['a non-URL', 'ema'],
			['a C0 control', 'https://www.ema.europa.eu/\u0001'],
			['a C1 control', 'https://www.ema.europa.eu/\u0085'],
			['a DEL', 'https://www.ema.europa.eu/\u007f'],
			['a trailing newline', 'https://www.ema.europa.eu/\n'],
			['a leading space', ' https://www.ema.europa.eu/'],
			['a number', 5],
			['null', null],
		])('rejects %s', (_name, value) => {
			expect(() => parseActorInput({ startUrl, emaStartUrl: value })).toThrow(RangeError);
		});

		it('reports a malformed hostRates as an input error, not as a missing EMA rate', () => {
			expect(() => parseActorInput({ startUrl, emaStartUrl, hostRates: 'not-a-rate' })).toThrow(RangeError);
		});

		it('does not echo the rejected value', () => {
			expect(() => parseActorInput({ startUrl, emaStartUrl: 'ftp://user:secret@host/' })).toThrow(
				expect.objectContaining({ message: expect.not.stringContaining('secret') }),
			);
		});
	});

	it('accepts several valid host rates', () => {
		const hostRates = 'nrpzs.uzis.cz=1/s,fixture=10/m:burst=3';
		expect(parseActorInput({ startUrl: NRPZS_LIST, hostRates }).hostRates).toBe(hostRates);
	});

	it('does not echo the rejected value', () => {
		const error = (() => {
			try {
				return parseActorInput({ startUrl: 'ftp://user:secret@host/' });
			} catch (caught) {
				return caught;
			}
		})();
		expect(error).toBeInstanceOf(RangeError);
		expect((error as Error).message).not.toContain('secret');
	});
});

describe('ingest delivery input', () => {
	const startUrl = NRPZS_LIST;
	const ingestToken = 'a'.repeat(32);

	it('takes the base URL and the token together', () => {
		expect(
			parseActorInput({ startUrl, ingestUrl: 'https://abc.lambda-url.eu-north-1.on.aws/', ingestToken }).ingest,
		).toEqual({
			baseUrl: 'https://abc.lambda-url.eu-north-1.on.aws',
			token: ingestToken,
		});
	});

	it.each(['http://localhost:8080/', 'http://127.0.0.1:8080/', 'http://[::1]:8080/'])(
		'accepts %s for a run on the local machine',
		(ingestUrl) => expect(parseActorInput({ startUrl, ingestUrl, ingestToken }).ingest?.token).toBe(ingestToken),
	);

	it('leaves ingest out when neither field is set', () => {
		expect(parseActorInput({ startUrl })).not.toHaveProperty('ingest');
	});

	it.each([
		['a URL without a token', { ingestUrl: 'https://ingest.example/' }],
		['a token without a URL', { ingestToken }],
		['a URL with credentials', { ingestUrl: 'https://user:pw@ingest.example/', ingestToken }],
		['a URL with a path', { ingestUrl: 'https://ingest.example/ingest', ingestToken }],
		['a URL with a query', { ingestUrl: 'https://ingest.example/?x=1', ingestToken }],
		['a URL with a fragment', { ingestUrl: 'https://ingest.example/#x', ingestToken }],
		['a URL with a trailing newline', { ingestUrl: 'https://ingest.example/\n', ingestToken }],
		['a URL with a C1 control', { ingestUrl: 'https://ingest.example/\u0085', ingestToken }],
		['a file: URL', { ingestUrl: 'file:///etc/passwd', ingestToken }],
		['an http: URL on another host', { ingestUrl: 'http://ingest.example/', ingestToken }],
		['an http: URL on a look-alike of localhost', { ingestUrl: 'http://localhost.example.com/', ingestToken }],
		['a token with a trailing newline', { ingestUrl: 'https://ingest.example/', ingestToken: `${ingestToken}\n` }],
		['a token with a space', { ingestUrl: 'https://ingest.example/', ingestToken: `${ingestToken} x` }],
		['a token with a C0 control', { ingestUrl: 'https://ingest.example/', ingestToken: `${ingestToken}\u0001` }],
		['a token with a DEL', { ingestUrl: 'https://ingest.example/', ingestToken: `${ingestToken}\u007f` }],
		['a token with a C1 control', { ingestUrl: 'https://ingest.example/', ingestToken: `${ingestToken}\u0085` }],
		['a whitespace-only token', { ingestUrl: 'https://ingest.example/', ingestToken: ' '.repeat(20) }],
		['a short token', { ingestUrl: 'https://ingest.example/', ingestToken: 'a'.repeat(15) }],
		['an overlong token', { ingestUrl: 'https://ingest.example/', ingestToken: 'a'.repeat(513) }],
		['a numeric token', { ingestUrl: 'https://ingest.example/', ingestToken: 1234567890123456 }],
	])('rejects %s', (_name, extra) => {
		expect(() => parseActorInput({ startUrl, ...extra })).toThrow(RangeError);
	});

	it('never puts the token in the error message', () => {
		const secret = `${ingestToken}\u0001`;
		const attempt = () => parseActorInput({ startUrl, ingestUrl: 'https://ingest.example/', ingestToken: secret });
		expect(attempt).toThrow(RangeError);
		expect(attempt).not.toThrow(ingestToken);
	});
});

// Apify validates the input against `.actor/input_schema.json` before the run starts; `parseActorInput` is the authority.
// A value the schema lets through but the model refuses would fail the run at start instead of at input validation.
describe('the Apify input schema agrees with the model', () => {
	const schema = JSON.parse(readFileSync(new URL('../.actor/input_schema.json', import.meta.url), 'utf8')) as {
		properties: Record<string, { pattern?: string; minLength?: number; maxLength?: number }>;
	};
	const accepts = (field: string, value: string) => {
		const { pattern, minLength = 0, maxLength = Infinity } = schema.properties[field]!;
		return value.length >= minLength && value.length <= maxLength && new RegExp(pattern ?? '.*', 'u').test(value);
	};
	const startUrl = NRPZS_LIST;
	const token = 'a'.repeat(32);
	const modelAccepts = (extra: object) => {
		try {
			parseActorInput({ startUrl, ...extra });
			return true;
		} catch {
			return false;
		}
	};

	const candidates = [
		'https://ingest.example',
		'https://ingest.example/',
		'https://abc.lambda-url.eu-north-1.on.aws/',
		'https://ingest.example:8443',
		'http://localhost:8080',
		'http://127.0.0.1',
		'http://[::1]:9',
		'http://ingest.example',
		'https://x\u0001',
		'https://x:99999999',
		'https://a:b',
		'https://%00',
		'https://',
		'https://x\n',
		'https://ingest.example/path',
		'https://u:p@ingest.example',
		'ftp://ingest.example',
		'https://x.y/.',
	];
	const letThrough = candidates.filter((ingestUrl) => accepts('ingestUrl', ingestUrl));

	it('has candidates the schema lets through, and candidates it refuses', () => {
		expect(letThrough.length).toBeGreaterThan(5);
		expect(letThrough.length).toBeLessThan(candidates.length);
	});

	it.each(letThrough)('lets nothing through that the model refuses: ingestUrl %j', (ingestUrl) =>
		expect(modelAccepts({ ingestUrl, ingestToken: token })).toBe(true),
	);

	// The Apify CLI refuses `minLength`, `maxLength` and `pattern` on an `isSecret` field ("is not allowed"), so the schema
	// cannot constrain the token and the model alone refuses a bad one at the start of the run.
	it('puts no constraint on the secret token, which the Apify CLI would refuse', () => {
		const { pattern, minLength, maxLength } = schema.properties['ingestToken']!;
		expect({ pattern, minLength, maxLength }).toEqual({});
	});

	it.each(['a'.repeat(15), 'a'.repeat(513), `${token}\n`, `${token} x`, `${token}\u0085`, `${token}\u007f`])(
		'refuses the token %#',
		(ingestToken) => {
			expect(modelAccepts({ ingestUrl: 'https://ingest.example', ingestToken })).toBe(false);
		},
	);

	it('accepts a token of 16 to 512 visible characters', () => {
		for (const ingestToken of ['a'.repeat(16), token, 'a'.repeat(512)]) {
			expect(modelAccepts({ ingestUrl: 'https://ingest.example', ingestToken })).toBe(true);
		}
	});
});
