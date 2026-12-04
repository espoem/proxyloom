import { describe, expect, it } from 'vitest';
import { runInput, verdict, type Run } from './apify-run.ts';

const env = {
	ACTOR_START_URL: 'https://nrpzs.uzis.cz/index.php',
	INGEST_URL: 'https://abc.lambda-url.eu-north-1.on.aws/',
	INGEST_TOKEN: 'a'.repeat(32),
};
const run = (status: string): Run => ({ id: 'r1', status, defaultKeyValueStoreId: 's1' });

describe('runInput', () => {
	it('is one host, a few records and the ingest target without a trailing slash', () => {
		expect(runInput(env)).toEqual({
			startUrl: env.ACTOR_START_URL,
			maxRecords: 20,
			hostRates: 'nrpzs.uzis.cz=1/s',
			ingestUrl: 'https://abc.lambda-url.eu-north-1.on.aws',
			ingestToken: env.INGEST_TOKEN,
		});
	});

	it.each(['https://www.ema.europa.eu/en', 'https://nrpzs.uzis.cz.evil.example/', 'https://example.com/'])(
		'refuses a start URL outside the allowlist: %s',
		(startUrl) => expect(() => runInput({ ...env, ACTOR_START_URL: startUrl })).toThrow('allowlist'),
	);
});

describe('verdict', () => {
	it('accepts a succeeded run that delivered records', () =>
		expect(verdict(run('SUCCEEDED'), { ingested: 12 })).toBeUndefined());

	it.each(['FAILED', 'ABORTED', 'TIMED-OUT', 'RUNNING'])('rejects a run that ended as %s', (status) =>
		expect(verdict(run(status), { ingested: 12 })).toContain(status),
	);

	it.each([undefined, null, {}, { ingested: 0 }, { ingested: 1.5 }, { ingested: '3' }])(
		'rejects a succeeded run with the output %j',
		(output) => expect(verdict(run('SUCCEEDED'), output)).toContain('no record'),
	);
});
