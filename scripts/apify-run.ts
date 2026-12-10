// One short run of the deployed Actor on the Apify platform (.github/workflows/deploy.yml, docs/runbooks/production.md).
//
// Starts `proxyloom-crawler` with the deployed ingest URL and token as input, a tiny allowlist (one host, a few
// records) and waits for the end. The run must succeed and the ingest API must have accepted at least one record. The
// Apify token comes from the environment and is sent only in the Authorization header; the ingest token goes into the
// run input as the secret field the Actor schema declares, and neither is ever printed. The run's cost is printed so
// the runbook's figure can be checked against a real run.
//
// The run is bounded three ways, because a platform run is billed while it lives: the platform stops it at
// RUN_TIMEOUT_SECONDS, this script gives up waiting at LOCAL_DEADLINE_SECONDS and then aborts it, and a `finally`
// aborts a run that is still alive when anything else throws. An abort is checked: the script reads the run again until
// it is terminal and fails loudly if it is not. Memory is the smallest size a Cheerio (HTTP-only) crawl of one host
// needs; the Free plan pays 0.2 USD per compute unit (1 GB-hour), so the ceiling is
// RUN_MEMORY_MB / 1024 * RUN_TIMEOUT_SECONDS / 3600 * 0.2 USD (docs/runbooks/actor.md).
import { appendFileSync } from 'node:fs';
import * as z from 'zod/mini';
import { INGEST_FUNCTION_URL } from './proxyloom-names.ts';

const API = 'https://api.apify.com/v2';
const ACTOR = '~proxyloom-crawler';
const MAX_RECORDS = 20;
/** One rate per Source host, the Actor's own defaults (apps/actor/src/input.ts): NRPZS 1/s, EMA one request per six seconds. */
const HOST_RATES = 'nrpzs.uzis.cz=1/s,www.ema.europa.eu=10/m:burst=1';
/** The EPAR pages the platform run reads, so it also exercises `/ingest/medicines` (the live EMA has no crawlable list). */
export const EMA_EPAR_URLS = ['https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic'];
/** The platform stops the run here (query `timeout`). */
export const RUN_TIMEOUT_SECONDS = 300;
/** The smallest memory of a Cheerio crawl of one host; raise it only when a run dies out of memory. */
export const RUN_MEMORY_MB = 512;
/** Apify honours these two on pay-per-result and pay-per-event Actors; this Actor is free to run, so they are a guard if it changes. */
const MAX_ITEMS = MAX_RECORDS;
const MAX_TOTAL_CHARGE_USD = 0.05;
/** This script stops waiting a little after the platform would, then aborts. */
export const LOCAL_DEADLINE_SECONDS = RUN_TIMEOUT_SECONDS + 30;
const ABORT_CHECK_SECONDS = 60;
const MIN_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 15_000;
const POLL_SECONDS = 20;
const LIVE = ['READY', 'RUNNING', 'ABORTING', 'TIMING-OUT'];

const Env = z.object({
	APIFY_TOKEN: z.string().check(z.minLength(10)),
	INGEST_URL: z
		.string()
		.check(z.regex(INGEST_FUNCTION_URL, 'must be the https Function URL of the ingest Lambda in eu-north-1')),
	INGEST_TOKEN: z.string().check(z.regex(/^[\x21-\x7e]{16,512}$/)),
	ACTOR_START_URL: z.url({ protocol: /^https$/ }),
});

export const Run = z.object({
	id: z.string(),
	status: z.string(),
	defaultKeyValueStoreId: z.string(),
	usageTotalUsd: z.optional(z.number()),
});
export type Run = z.infer<typeof Run>;
const Envelope = z.object({ data: Run });
const Builds = z.object({ data: z.object({ items: z.array(z.object({ status: z.string() })) }) });

/** The input of the short run: the NRPZS district list and one EPAR, at most MAX_RECORDS records each, delivered to the deployed ingest. */
export function runInput(env: { ACTOR_START_URL: string; INGEST_URL: string; INGEST_TOKEN: string }) {
	const host = new URL(env.ACTOR_START_URL).hostname;
	if (host !== 'nrpzs.uzis.cz') throw new Error(`The allowlist is nrpzs.uzis.cz only, the start URL is on ${host}`);
	if (!/^CZ[0-9A-Z]{4}$/.test(new URL(env.ACTOR_START_URL).searchParams.get('okres') ?? '')) {
		throw new Error(
			'The start URL must be a per-district NRPZS list: its okres parameter is a district code, for example CZ0642',
		);
	}
	return {
		startUrl: env.ACTOR_START_URL,
		emaEparUrls: EMA_EPAR_URLS,
		maxRecords: MAX_RECORDS,
		hostRates: HOST_RATES,
		ingestUrl: env.INGEST_URL.replace(/\/$/, ''),
		ingestToken: env.INGEST_TOKEN,
	};
}

const Output = z.object({ ingest: z.object({ recordsDelivered: z.number().check(z.int(), z.minimum(1)) }) });

/** Whether the run did what the deploy needs: it ended SUCCEEDED and the ingest API took at least one record. */
export function verdict(run: Run, output: unknown): string | undefined {
	if (run.status !== 'SUCCEEDED') return `The run ended as ${run.status}`;
	if (!z.safeParse(Output, output).success)
		return 'The run delivered no record to the ingest API (OUTPUT.ingest.recordsDelivered < 1)';
	return undefined;
}

export interface ApifyApi {
	/** The status of the newest build of the Actor: `apify push` waits for it, and this proves it ended well. */
	latestBuildStatus(): Promise<string | undefined>;
	start(input: object): Promise<Run>;
	get(id: string): Promise<Run>;
	abort(id: string): Promise<void>;
	output(run: Run): Promise<unknown>;
}

export interface Clock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

const runOf = async (response: Response) => z.parse(Envelope, await response.json()).data;

function realApi(token: string): ApifyApi {
	const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
		const response = await fetch(`${API}${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			signal: AbortSignal.timeout(60_000),
		});
		if (!response.ok)
			throw new Error(`Apify ${init.method ?? 'GET'} ${path.split('?')[0]} answered ${response.status}`);
		return response;
	};
	const limits = new URLSearchParams({
		timeout: String(RUN_TIMEOUT_SECONDS),
		memory: String(RUN_MEMORY_MB),
		maxItems: String(MAX_ITEMS),
		maxTotalChargeUsd: String(MAX_TOTAL_CHARGE_USD),
		waitForFinish: String(POLL_SECONDS),
	});
	return {
		latestBuildStatus: async () =>
			z.parse(Builds, await (await call(`/acts/${ACTOR}/builds?desc=1&limit=1`)).json()).data.items[0]?.status,
		start: async (input) =>
			runOf(await call(`/acts/${ACTOR}/runs?${limits}`, { method: 'POST', body: JSON.stringify(input) })),
		get: async (id) => runOf(await call(`/actor-runs/${id}?waitForFinish=${POLL_SECONDS}`)),
		abort: async (id) => void (await call(`/actor-runs/${id}/abort`, { method: 'POST' })),
		output: async (run) => {
			const stored = await call(`/key-value-stores/${run.defaultKeyValueStoreId}/records/OUTPUT`).catch(
				() => undefined,
			);
			return stored ? ((await stored.json()) as unknown) : undefined;
		},
	};
}

/**
 * Starts the run and waits for its end, or aborts it at the local deadline. Whatever happens, a run still alive when this
 * returns or throws has been aborted and read back as terminal (or the error says it could not be).
 */
export async function execute(api: ApifyApi, input: object, clock: Clock, log: (line: string) => void) {
	const build = await api.latestBuildStatus();
	if (build !== 'SUCCEEDED')
		throw new Error(`The newest build of the Actor is ${build ?? 'missing'}, not SUCCEEDED; nothing was started`);
	let run = await api.start(input);
	log(`run ${run.id} started`);
	try {
		const stop = clock.now() + LOCAL_DEADLINE_SECONDS * 1000;
		let pause = MIN_PAUSE_MS;
		while (LIVE.includes(run.status) && clock.now() < stop) {
			const began = clock.now();
			run = await api.get(run.id);
			// `waitForFinish` blocks on the server; a call that came back at once (a READY run, an ignored parameter) must not
			// turn this loop into a request storm: pause, a little longer each time.
			if (LIVE.includes(run.status) && clock.now() - began < MIN_PAUSE_MS) {
				await clock.sleep(pause);
				pause = Math.min(pause * 2, MAX_PAUSE_MS);
			}
		}
		if (LIVE.includes(run.status)) log(`run ${run.id} is still ${run.status} at the local deadline; aborting`);
	} finally {
		run = await abortIfAlive(api, run, clock, log);
	}
	return { run, output: await api.output(run) };
}

async function abortIfAlive(api: ApifyApi, run: Run, clock: Clock, log: (line: string) => void): Promise<Run> {
	if (!LIVE.includes(run.status)) return run;
	await api.abort(run.id);
	const stop = clock.now() + ABORT_CHECK_SECONDS * 1000;
	let current = run;
	while (clock.now() < stop) {
		current = await api.get(run.id);
		if (!LIVE.includes(current.status)) {
			log(`run ${run.id} aborted: ${current.status}`);
			return current;
		}
		await clock.sleep(2_000);
	}
	throw new Error(
		`Run ${run.id} is still ${current.status} ${ABORT_CHECK_SECONDS}s after the abort; stop it in the Apify console`,
	);
}

async function main(): Promise<void> {
	const parsed = z.safeParse(Env, process.env);
	if (!parsed.success) throw new Error(`The environment is not what the run needs:\n${z.prettifyError(parsed.error)}`);
	const env = parsed.data;
	const { run, output } = await execute(
		realApi(env.APIFY_TOKEN),
		runInput(env),
		{ now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
		(line) => console.log(line),
	);
	const problem = verdict(run, output);
	const cost = run.usageTotalUsd === undefined ? 'unknown' : `${run.usageTotalUsd.toFixed(4)} USD`;
	console.log(`run ${run.id}: ${run.status}, cost ${cost}`);
	if (process.env['GITHUB_STEP_SUMMARY'])
		appendFileSync(
			process.env['GITHUB_STEP_SUMMARY'],
			`Actor run \`${run.id}\`: ${run.status}, platform cost ${cost}.\n`,
		);
	if (problem) throw new Error(problem);
	console.log('ok   the Actor ran on the platform and the ingest API accepted its records');
}

if (import.meta.main) {
	await main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
