import { describe, expect, it } from 'vitest';
import {
	execute,
	LOCAL_DEADLINE_SECONDS,
	EMA_EPAR_URLS,
	RUN_MEMORY_MB,
	RUN_TIMEOUT_SECONDS,
	runInput,
	verdict,
	type ApifyApi,
	type Run,
} from './apify-run.ts';
import { parseActorInput } from '../apps/actor/src/input.ts';
import { INGEST_FUNCTION_URL } from './proxyloom-names.ts';

const env = {
	ACTOR_START_URL: 'https://nrpzs.uzis.cz/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&okres=CZ0642',
	INGEST_URL: 'https://abc.lambda-url.eu-north-1.on.aws/',
	INGEST_TOKEN: 'a'.repeat(32),
};
const run = (status: string): Run => ({ id: 'r1', status, defaultKeyValueStoreId: 's1' });

describe('the ingest URL', () => {
	it.each([
		'https://evil.example',
		'http://abc.lambda-url.eu-north-1.on.aws',
		'https://abc.lambda-url.eu-west-1.on.aws',
		'https://abc.lambda-url.eu-north-1.on.aws.evil.example',
	])('is refused for %s', (url) => expect(INGEST_FUNCTION_URL.test(url)).toBe(false));
});

describe('runInput against the Actor input check', () => {
	it('is accepted by the Actor, keeps the NRPZS okres start URL and crawls EMA too', () => {
		const parsed = parseActorInput(runInput(env));
		expect(parsed.startUrl).toBe(env.ACTOR_START_URL);
		expect(parsed.emaEparUrls).toEqual(EMA_EPAR_URLS);
		expect(parsed.ingest?.baseUrl).toBe('https://abc.lambda-url.eu-north-1.on.aws');
	});
});

describe('runInput', () => {
	it('is one host, a few records and the ingest target without a trailing slash', () => {
		expect(runInput(env)).toEqual({
			startUrl: env.ACTOR_START_URL,
			emaEparUrls: ['https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic'],
			maxRecords: 20,
			hostRates: 'nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1',
			ingestUrl: 'https://abc.lambda-url.eu-north-1.on.aws',
			ingestToken: env.INGEST_TOKEN,
		});
	});

	it.each([
		'https://nrpzs.uzis.cz/index.php',
		'https://nrpzs.uzis.cz/index.php?q=ordinace',
		'https://nrpzs.uzis.cz/index.php?okres=',
		'https://nrpzs.uzis.cz/index.php?okres=064',
	])('refuses the NRPZS start URL %s, which names no district', (startUrl) =>
		expect(() => runInput({ ...env, ACTOR_START_URL: startUrl })).toThrow('per-district'),
	);

	it.each(['https://www.ema.europa.eu/en', 'https://nrpzs.uzis.cz.evil.example/', 'https://example.com/'])(
		'refuses a start URL outside the allowlist: %s',
		(startUrl) => expect(() => runInput({ ...env, ACTOR_START_URL: startUrl })).toThrow('allowlist'),
	);
});

describe('verdict', () => {
	it('accepts a succeeded run that delivered records', () =>
		expect(verdict(run('SUCCEEDED'), { ingest: { recordsDelivered: 12 } })).toBeUndefined());

	it.each(['FAILED', 'ABORTED', 'TIMED-OUT', 'RUNNING'])('rejects a run that ended as %s', (status) =>
		expect(verdict(run(status), { ingest: { recordsDelivered: 12 } })).toContain(status),
	);

	it.each([
		undefined,
		null,
		{},
		{ ingested: 12 },
		{ ingest: { recordsDelivered: 0 } },
		{ ingest: { recordsDelivered: 1.5 } },
		{ ingest: { recordsDelivered: '3' } },
	])('rejects a succeeded run with the output %j', (output) =>
		expect(verdict(run('SUCCEEDED'), output)).toContain('no record'),
	);
});

/** A platform that never finishes the run unless `abortWorks`, on a clock that only moves when the script sleeps or polls. */
function fakePlatform(options: { abortWorks: boolean; endsAfterSeconds?: number; build?: string }) {
	let time = 0;
	const calls: string[] = [];
	let aborted = false;
	const state = (): Run => ({
		id: 'r1',
		status:
			aborted && options.abortWorks
				? 'ABORTED'
				: time >= (options.endsAfterSeconds ?? Infinity) * 1000
					? 'SUCCEEDED'
					: 'RUNNING',
		defaultKeyValueStoreId: 's1',
	});
	const api: ApifyApi = {
		latestBuildStatus: async () => options.build ?? 'SUCCEEDED',
		start: async () => state(),
		get: async () => {
			time += 20_000;
			calls.push('get');
			return state();
		},
		abort: async () => {
			calls.push('abort');
			aborted = true;
		},
		output: async () => ({ ingest: { recordsDelivered: 3 } }),
	};
	const clock = { now: () => time, sleep: async (ms: number) => void (time += ms) };
	return { api, clock, calls, elapsedSeconds: () => time / 1000 };
}

describe('the run is bounded', () => {
	it('asks the platform for a timeout and the smallest memory that works', () => {
		expect(RUN_TIMEOUT_SECONDS).toBe(300);
		expect(RUN_MEMORY_MB).toBe(512);
		expect(LOCAL_DEADLINE_SECONDS).toBeGreaterThan(RUN_TIMEOUT_SECONDS);
	});

	it.each(['FAILED', 'RUNNING', undefined])('starts nothing when the newest build is %s', async (build) => {
		const platform = fakePlatform({ abortWorks: true, ...(build === undefined ? {} : { build }) });
		platform.api.latestBuildStatus = async () => build;
		await expect(execute(platform.api, {}, platform.clock, () => {})).rejects.toThrow(/not SUCCEEDED/);
		expect(platform.calls).toEqual([]);
	});

	it('backs off when the API answers at once instead of hammering it for the whole deadline', async () => {
		const platform = fakePlatform({ abortWorks: true });
		let gets = 0;
		let aborted = false;
		platform.api.abort = async () => void (aborted = true);
		platform.api.get = async () => {
			gets += 1;
			return { id: 'r1', status: aborted ? 'ABORTED' : 'RUNNING', defaultKeyValueStoreId: 's1' };
		};
		await execute(platform.api, {}, platform.clock, () => {});
		// 1, 2, 4, 8 s, then 15 s steps: about 25 calls in 330 s, not hundreds.
		expect(gets).toBeLessThan(40);
	});

	it('does not abort a run that finishes in time', async () => {
		const platform = fakePlatform({ abortWorks: true, endsAfterSeconds: 100 });
		const { run: finished } = await execute(platform.api, {}, platform.clock, () => {});
		expect(finished.status).toBe('SUCCEEDED');
		expect(platform.calls).not.toContain('abort');
	});

	it('aborts a run that outlives the local deadline, and reads it back as terminal', async () => {
		const platform = fakePlatform({ abortWorks: true });
		const lines: string[] = [];
		const { run: finished } = await execute(platform.api, {}, platform.clock, (line) => lines.push(line));
		expect(finished.status).toBe('ABORTED');
		expect(platform.calls.filter((call) => call === 'abort')).toHaveLength(1);
		expect(platform.elapsedSeconds()).toBeLessThan(LOCAL_DEADLINE_SECONDS + 60);
		expect(lines.join('\n')).toContain('aborted: ABORTED');
	});

	it('fails when the abort does not take effect', async () => {
		const platform = fakePlatform({ abortWorks: false });
		await expect(execute(platform.api, {}, platform.clock, () => {})).rejects.toThrow(/after the abort/);
	});

	it('aborts a live run when polling itself fails', async () => {
		const platform = fakePlatform({ abortWorks: true });
		let polls = 0;
		const get = platform.api.get;
		platform.api.get = async (id) => {
			if (++polls === 2) throw new Error('Apify GET answered 502');
			return get(id);
		};
		await expect(execute(platform.api, {}, platform.clock, () => {})).rejects.toThrow('502');
		expect(platform.calls).toContain('abort');
	});
});
