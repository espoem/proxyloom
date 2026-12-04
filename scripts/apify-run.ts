// One short run of the deployed Actor on the Apify platform (.github/workflows/deploy.yml, docs/runbooks/production.md).
//
// Starts `proxyloom-crawler` with the deployed ingest URL and token as input, a tiny allowlist (one host, a few
// records) and waits for the end. The run must succeed and the ingest API must have accepted at least one record. The
// Apify token comes from the environment and is sent only in the Authorization header; the ingest token goes into the
// run input as the secret field the Actor schema declares, and neither is ever printed. The run's cost is printed so
// the runbook's figure can be checked against a real run.
import { appendFileSync } from 'node:fs';
import * as z from 'zod/mini';

const API = 'https://api.apify.com/v2';
const ACTOR = '~proxyloom-crawler';
const MAX_RECORDS = 20;
const HOST_RATES = 'nrpzs.uzis.cz=1/s';
const WAIT_SECONDS = 600;

const Env = z.object({
	APIFY_TOKEN: z.string().check(z.minLength(10)),
	INGEST_URL: z.url({ protocol: /^https$/ }),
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

/** The input of the short run: one host, one Source, at most MAX_RECORDS records, delivered to the deployed ingest. */
export function runInput(env: { ACTOR_START_URL: string; INGEST_URL: string; INGEST_TOKEN: string }) {
	const host = new URL(env.ACTOR_START_URL).hostname;
	if (host !== 'nrpzs.uzis.cz') throw new Error(`The allowlist is nrpzs.uzis.cz only, the start URL is on ${host}`);
	return {
		startUrl: env.ACTOR_START_URL,
		maxRecords: MAX_RECORDS,
		hostRates: HOST_RATES,
		ingestUrl: env.INGEST_URL.replace(/\/$/, ''),
		ingestToken: env.INGEST_TOKEN,
	};
}

const Output = z.object({ ingested: z.number().check(z.int(), z.minimum(1)) });

/** Whether the run did what the deploy needs: it ended SUCCEEDED and the ingest API took at least one record. */
export function verdict(run: Run, output: unknown): string | undefined {
	if (run.status !== 'SUCCEEDED') return `The run ended as ${run.status}`;
	if (!z.safeParse(Output, output).success)
		return 'The run delivered no record to the ingest API (OUTPUT.ingested < 1)';
	return undefined;
}

async function api(token: string, path: string, init: RequestInit = {}): Promise<Response> {
	const response = await fetch(`${API}${path}`, {
		...init,
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		signal: AbortSignal.timeout(60_000),
	});
	if (!response.ok) throw new Error(`Apify ${init.method ?? 'GET'} ${path.split('?')[0]} answered ${response.status}`);
	return response;
}

async function main(): Promise<void> {
	const parsed = z.safeParse(Env, process.env);
	if (!parsed.success) throw new Error(`The environment is not what the run needs:\n${z.prettifyError(parsed.error)}`);
	const env = parsed.data;
	const input = runInput(env);
	const started = await api(env.APIFY_TOKEN, `/acts/${ACTOR}/runs?waitForFinish=60`, {
		method: 'POST',
		body: JSON.stringify(input),
	});
	let run = z.parse(Envelope, await started.json()).data;
	console.log(`run ${run.id} started`);
	for (const stop = Date.now() + WAIT_SECONDS * 1000; ['READY', 'RUNNING'].includes(run.status) && Date.now() < stop;) {
		run = z.parse(Envelope, await (await api(env.APIFY_TOKEN, `/actor-runs/${run.id}?waitForFinish=60`)).json()).data;
	}
	const stored = await fetch(`${API}/key-value-stores/${run.defaultKeyValueStoreId}/records/OUTPUT`, {
		headers: { authorization: `Bearer ${env.APIFY_TOKEN}` },
		signal: AbortSignal.timeout(60_000),
	});
	const output: unknown = stored.ok ? await stored.json() : undefined;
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
