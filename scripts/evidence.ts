// The accuracy numbers in the README, kept as data and rendered from it. `docs/evidence/measurements.json` names each
// run with its date, the commands that produced it and the machine it ran on, and points at the raw files the commands
// wrote: the Actor's `OUTPUT` record and the `accuracy.evaluated.v1` event. This script turns them into the Markdown
// between the evidence markers of README.md, and `evidence.spec.ts` fails when the README differs from the rendering.
// The fragment has no file of its own: its links are relative to the README. See docs/adr/0011 and docs/runbooks/local.md,
// "Refresh the evidence".
//
//   node scripts/evidence.ts record <real|fixture> --crawl <OUTPUT file> --event <jsonl file> --note N [--failure F]
//                                                 copy the raw files byte for byte into docs/evidence and replace the run in the data
//   node scripts/evidence.ts render               rewrite the README block
//   node scripts/evidence.ts check                exit 1 when the README block is stale or the raw files disagree with the data
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, release, type } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import * as z from 'zod/mini';

const root = resolve(import.meta.dirname, '..');
const MEASUREMENTS = 'docs/evidence/measurements.json';
const README = 'README.md';
const CRAWL_RAW = 'docs/evidence/crawl-raw.json';
const EVENT_RAW = 'docs/evidence/accuracy-raw.json';

/** The commands of a refresh, as the local runbook (section 7) spells them; `evidence.spec.ts` finds both there. */
export const CRAWL_COMMAND = 'pnpm dlx apify-cli@1.14.0 run --purge';
export const EVAL_COMMAND =
	"python -c \"from datetime import date; from proxyloom_accuracy_eval.handler import handler; handler({'run_id': f'real-{date.today()}'})\"";
/** What the run stood on besides the machine: the same on every refresh, as the runbook starts it. */
export const SETUP =
	'crawl through two tinyproxy upstreams, PostgreSQL 18.7 and floci 2.5.0 in Podman containers, loopback only';
export const START_MARKER = '<!-- evidence:start -->';
export const END_MARKER = '<!-- evidence:end -->';

/**
 * Text that lands in Markdown prose: one line, no control character (C0, DEL, C1), and none of the characters that
 * could close a code span, a table cell or the evidence block (`|`, a backtick, `<`, `>`). A trimmed text is not empty.
 */
const Text = z.string().check(z.regex(/^[^\p{Cc}|`<>]+$/u), z.regex(/^\S(?:.*\S)?$/));
/** A repository-relative path of a raw file: no `..`, no leading slash, nothing outside `docs/evidence/`. */
const RawPath = z.string().check(z.regex(/^docs\/evidence\/[a-z0-9][a-z0-9-]*\.json$/));
const Count = z.int().check(z.nonnegative());
// A share is a number in [0, 1] or an explicit null: `n/a`, a denominator of zero (ADR 0007).
const Ratio = z.nullable(z.number().check(z.nonnegative(), z.maximum(1)));

/**
 * What the Actor writes to the `OUTPUT` record of a run, one block per Source. The objects are loose: a field this
 * script does not render (`skippedByRobots`, the crawl's robots.txt evidence) stays in the raw file as it was read.
 */
const CrawlCounts = z.looseObject({
	recordsPushed: Count,
	recordsInvalid: Count,
	requestsSucceeded: Count,
	requestsFailed: Count,
});
export const CrawlOutput = z.looseObject({ ...CrawlCounts.shape, ema: z.optional(CrawlCounts) });
export type CrawlOutput = z.infer<typeof CrawlOutput>;

const SourceMetrics = z.object({
	ground_truth_keys: Count,
	matched_keys: Count,
	missing_keys: Count,
	extra_keys: Count,
	completeness: Ratio,
	rejected_truth_rows: Count,
	field_accuracy: z.record(z.string(), Ratio),
	freshness: z.object({
		records: Count,
		within_run_window: Count,
		under_one_hour: Count,
		under_one_day: Count,
		older: Count,
		within_run_window_share: Ratio,
	}),
});
const GroundTruth = z.object({
	url: z.string().check(z.regex(/^https?:\/\/[^\s\p{Cc}]+$/u)),
	retrieved_at: z.string(),
	sha256: z.string().check(z.regex(/^sha256:[0-9a-f]{64}$/)),
	size_bytes: Count,
});
/** The part of the `accuracy.evaluated.v1` event the README shows. Pydantic validated the whole event when it was emitted. */
export const AccuracyEvent = z.object({
	type: z.literal('cz.espoem.proxyloom.accuracy.evaluated.v1'),
	data: z.object({
		run_id: z.string(),
		run_date: z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/)),
		sources: z.object({ nrpzs: SourceMetrics, ema: SourceMetrics }),
		ground_truth: z.object({ nrpzs: GroundTruth, ema: GroundTruth }),
	}),
});
export type AccuracyEvent = z.infer<typeof AccuracyEvent>;

const Run = z.object({
	/** `real`: the Actor crawled the live Sources. `fixture`: a live Source was unreachable or refused, see `failure`. */
	kind: z.enum(['real', 'fixture']),
	// No `m` flag: `$` does not match before a trailing newline in JavaScript.
	measuredOn: z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/)),
	crawlCommand: Text,
	evalCommand: Text,
	environment: Text,
	/** What the run showed that the numbers alone do not. */
	note: Text,
	/** Which Source failed and how, as the crawl reported it; required for a fixture run and refused for a real one. */
	failure: z.optional(Text),
	crawlRaw: RawPath,
	eventRaw: RawPath,
});
export const Measurements = z.object({
	accuracy: Run.check(
		z.refine((run) => (run.kind === 'fixture') === (run.failure !== undefined), {
			error: 'a fixture run records the failure that caused it, and a real run has none',
			path: ['failure'],
		}),
	),
});
export type Measurements = z.infer<typeof Measurements>;
type Run = z.infer<typeof Run>;
const KIND_TITLE = {
	real: 'Real run against the live NRPZS and EMA sites',
	fixture: 'Fixture run (the fixture site, not a live Source)',
} as const;

/** The raw files of the run, read once: the renderer takes them as values so a test needs no file system. */
export interface RawRun {
	crawl: CrawlOutput;
	event: AccuracyEvent;
}

/** Pads every cell to its column width, the layout oxfmt gives a Markdown table, so a formatter run changes nothing. */
function table(header: string[], rows: string[][]): string[] {
	const widths = header.map((cell, column) => Math.max(cell.length, 3, ...rows.map((row) => row[column]!.length)));
	const line = (cells: string[]) => `| ${cells.map((cell, column) => cell.padEnd(widths[column]!)).join(' | ')} |`;
	return [line(header), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)];
}

const NUMBER = new Intl.NumberFormat('en-US');
const count = (value: number) => NUMBER.format(value);
/** A share as a percentage; `n/a` for null. One decimal, so 2 of 300,000 shows as 0.0% beside its counts. */
const share = (value: number | null) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const SOURCE_NAME = { nrpzs: 'NRPZS', ema: 'EMA' } as const;
const sizeMb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** The Markdown fragment for one run: what was run and when, what the crawl did, and the accuracy it measured. */
function renderRun(run: Run, raw: RawRun): string[] {
	const { crawl, event } = raw;
	const data = event.data;
	const crawlRows: string[][] = [
		[
			'NRPZS',
			count(crawl.requestsSucceeded),
			count(crawl.requestsFailed),
			count(crawl.recordsPushed),
			count(crawl.recordsInvalid),
		],
	];
	if (crawl.ema) {
		const ema = crawl.ema;
		crawlRows.push([
			'EMA',
			count(ema.requestsSucceeded),
			count(ema.requestsFailed),
			count(ema.recordsPushed),
			count(ema.recordsInvalid),
		]);
	}
	const metricRows = (['nrpzs', 'ema'] as const).map((source) => {
		const metric = data.sources[source];
		const fields = Object.entries(metric.field_accuracy)
			.toSorted(([a], [b]) => a.localeCompare(b))
			.map(([name, value]) => `${name}: ${share(value)}`)
			.join(', ');
		return [
			SOURCE_NAME[source],
			count(metric.ground_truth_keys),
			count(metric.rejected_truth_rows),
			count(metric.matched_keys),
			share(metric.completeness),
			fields === '' ? 'n/a' : fields,
			`${share(metric.freshness.within_run_window_share)} (${count(metric.freshness.within_run_window)} of ${count(metric.freshness.records)})`,
		];
	});
	const files = (['nrpzs', 'ema'] as const).map((source) => {
		const file = data.ground_truth[source];
		return [SOURCE_NAME[source], `<${file.url}>`, file.retrieved_at, sizeMb(file.size_bytes), `\`${file.sha256}\``];
	});
	return [
		`#### ${KIND_TITLE[run.kind]}, ${run.measuredOn}`,
		'',
		`Crawl: \`${run.crawlCommand}\`. Evaluation: \`${run.evalCommand}\`. Environment: ${run.environment}. Run \`${data.run_id}\`. Raw files: [crawl OUTPUT](${run.crawlRaw}) and [accuracy.evaluated.v1 event](${run.eventRaw}).`,
		'',
		...(run.failure === undefined ? [] : [`Why a fixture: ${run.failure}.`, '']),
		run.note,
		'',
		...table(['Source', 'Requests ok', 'Requests failed', 'Records pushed', 'Records invalid'], crawlRows),
		'',
		...table(
			[
				'Source',
				'Ground-truth keys',
				'Rejected rows',
				'Matched',
				'Completeness',
				'Field accuracy',
				'Freshness in run window',
			],
			metricRows,
		),
		'',
		...table(['Ground truth', 'File', 'Retrieved at', 'Size', 'SHA-256'], files),
	];
}

/** The Markdown fragment for the measurements. */
export function renderFragment(data: Measurements, raw: RawRun): string {
	const lines: string[] = [
		'### Accuracy',
		'',
		"Completeness is the share of the official file's keys that the normalized database holds. Field accuracy is the share of matched records whose value agrees with the official file, per field. Rejected rows are rows of the official file the parser refused; they are not among the keys. Freshness is the share of records crawled inside the run window. `n/a` means the denominator was zero. The rules are in [ADR 0007](docs/adr/0007-accuracy-evaluation.md).",
	];
	lines.push('', ...renderRun(data.accuracy, raw));
	lines.push(
		'',
		'### Not measured',
		'',
		...table(
			['Measure', 'Status'],
			[
				[
					'Ingest-to-upserted latency',
					'not measured: it needs a kind or floci pipeline run with raw samples, and none was taken',
				],
				[
					'Anything on AWS or Apify',
					'not measured: no deploy has run ([production runbook](docs/runbooks/production.md))',
				],
			],
		),
		'',
	);
	return lines.join('\n');
}

/** Replaces the block between the markers of a README text with the fragment. */
export function spliceReadme(readme: string, fragment: string): string {
	const start = readme.indexOf(START_MARKER);
	const end = readme.indexOf(END_MARKER);
	if (start === -1 || end === -1 || end < start) throw new Error(`README needs ${START_MARKER} and ${END_MARKER}`);
	return `${readme.slice(0, start + START_MARKER.length)}\n\n${fragment}\n${readme.slice(end)}`;
}

/** The text between the markers of a README, as {@link spliceReadme} wrote it. */
export function readmeBlock(readme: string): string {
	const start = readme.indexOf(START_MARKER);
	const end = readme.indexOf(END_MARKER);
	if (start === -1 || end === -1 || end < start) throw new Error(`README needs ${START_MARKER} and ${END_MARKER}`);
	return readme.slice(start + START_MARKER.length, end);
}

/**
 * The last line of a JSONL file that parses as an `accuracy.evaluated.v1` event, as written: a partial final write or a
 * line the schema refuses must not hide the valid result before it, the rule of the Python renderer this script replaced.
 */
export function lastValidEvent(jsonl: string): string {
	for (const line of jsonl.split('\n').toReversed()) {
		try {
			if (z.safeParse(AccuracyEvent, JSON.parse(line) as unknown).success) return line;
		} catch {
			continue;
		}
	}
	throw new Error('no valid accuracy.evaluated.v1 event in the event file');
}

const SAME_NUMBER = 1e-9;
const sameShare = (stored: number | null, part: number, total: number): boolean =>
	total === 0 ? stored === null : stored !== null && Math.abs(stored - part / total) < SAME_NUMBER;

/** The ratios of one Source recomputed from its counts (ADR 0007): a hand-edited ratio disagrees with them. */
function checkMetrics(source: string, metric: AccuracyEvent['data']['sources']['nrpzs'], file: string): string[] {
	const problems: string[] = [];
	if (metric.matched_keys + metric.missing_keys !== metric.ground_truth_keys) {
		problems.push(`${file}: ${source} matched and missing keys do not add up to the ground-truth keys`);
	}
	if (!sameShare(metric.completeness, metric.matched_keys, metric.ground_truth_keys)) {
		problems.push(`${file}: ${source} completeness is not matched keys over ground-truth keys`);
	}
	const { freshness } = metric;
	const buckets = freshness.within_run_window + freshness.under_one_hour + freshness.under_one_day + freshness.older;
	if (buckets !== freshness.records) {
		problems.push(`${file}: ${source} freshness buckets do not add up to the records`);
	}
	if (!sameShare(freshness.within_run_window_share, freshness.within_run_window, freshness.records)) {
		problems.push(`${file}: ${source} within_run_window_share is not within_run_window over records`);
	}
	// A field share is correct values over matched keys: null without matches, a whole number of matches otherwise.
	for (const [name, value] of Object.entries(metric.field_accuracy)) {
		const correct = value === null ? null : value * metric.matched_keys;
		const consistent =
			metric.matched_keys === 0
				? value === null
				: value !== null && Math.abs(correct! - Math.round(correct!)) < SAME_NUMBER * metric.matched_keys;
		if (!consistent)
			problems.push(`${file}: ${source} field accuracy of ${name} is not a count of matched keys over matched keys`);
	}
	return problems;
}

/**
 * What a real run must show of the crawl: the OUTPUT names both Sources and each made a request. A run that crawled
 * nothing, or only one Source, is not a "real run against the live NRPZS and EMA sites".
 */
export function realRunProblems(crawl: CrawlOutput, file: string): string[] {
	const problems: string[] = [];
	if (crawl.requestsSucceeded + crawl.requestsFailed === 0) problems.push(`${file}: NRPZS made no request`);
	if (crawl.ema === undefined) problems.push(`${file}: the OUTPUT has no EMA block`);
	else if (crawl.ema.requestsSucceeded + crawl.ema.requestsFailed === 0) problems.push(`${file}: EMA made no request`);
	return problems;
}

/** The consistency a run must keep between its data entry and its raw files. */
export function checkRun(run: Run, raw: RawRun): string[] {
	const problems: string[] = [];
	if (raw.event.data.run_date !== run.measuredOn) {
		problems.push(`${run.eventRaw}: run_date ${raw.event.data.run_date} is not the measured date ${run.measuredOn}`);
	}
	for (const source of ['nrpzs', 'ema'] as const) {
		problems.push(...checkMetrics(source, raw.event.data.sources[source], run.eventRaw));
	}
	// The two files must tell one story. Records the Actor pushed must be in the database the evaluation read, or the run
	// skipped the ingest leg; and the evaluation cannot match or date more records than the crawl pushed into a database
	// that started empty (the runbook starts it so), which also bounds the completeness by the crawl counts.
	const pushed = { nrpzs: raw.crawl.recordsPushed, ema: raw.crawl.ema?.recordsPushed ?? 0 };
	for (const source of ['nrpzs', 'ema'] as const) {
		const metric = raw.event.data.sources[source];
		if (pushed[source] > 0 && metric.freshness.records === 0) {
			problems.push(`${run.crawlRaw}: ${source} records were pushed but the evaluated database holds none`);
		}
		if (metric.matched_keys > pushed[source]) {
			problems.push(
				`${run.eventRaw}: ${source} matched ${metric.matched_keys} keys but the crawl pushed ${pushed[source]} records`,
			);
		}
		if (metric.freshness.within_run_window > pushed[source]) {
			problems.push(
				`${run.eventRaw}: ${source} has ${metric.freshness.within_run_window} records in the run window but the crawl pushed ${pushed[source]}`,
			);
		}
	}
	if (run.kind === 'real') problems.push(...realRunProblems(raw.crawl, run.crawlRaw));
	return problems;
}

/** What a run of this script knows about the machine it measures on. */
export function describeMachine(): string {
	return `${type()} ${release()} ${arch()}, ${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, Node ${process.version}`;
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(join(root, path), 'utf8')) as unknown;

function readMeasurements(): Measurements {
	return z.parse(Measurements, readJson(MEASUREMENTS));
}
/** The raw files of the run, validated. */
export function readRaw(data: Measurements): RawRun {
	return {
		crawl: z.parse(CrawlOutput, readJson(data.accuracy.crawlRaw)),
		event: z.parse(AccuracyEvent, readJson(data.accuracy.eventRaw)),
	};
}
function render() {
	const data = readMeasurements();
	const fragment = renderFragment(data, readRaw(data));
	writeFileSync(join(root, README), spliceReadme(readFileSync(join(root, README), 'utf8'), fragment));
}

function record(kind: 'real' | 'fixture', values: ReturnType<typeof parseCli>['values']) {
	const { crawl, event, note, failure } = values;
	if (!crawl || !event || !note) throw new Error('record needs --crawl, --event and --note');
	// Both raw files are copied as they were written, after they validate: the OUTPUT as a whole file (every field kept),
	// the event as the one JSONL line that was read.
	const eventLine = lastValidEvent(readFileSync(event, 'utf8'));
	const parsed = z.parse(AccuracyEvent, JSON.parse(eventLine) as unknown);
	const crawlText = readFileSync(crawl, 'utf8');
	const crawlOutput = z.parse(CrawlOutput, JSON.parse(crawlText) as unknown);
	if (kind === 'real') {
		const problems = realRunProblems(crawlOutput, crawl);
		if (problems.length > 0) throw new Error(`${problems.join('; ')}. A real run crawled both live Sources`);
	}
	const accuracy = z.parse(Measurements, {
		accuracy: {
			kind,
			// The event states the day it was measured: the data cannot disagree with it.
			measuredOn: parsed.data.run_date,
			crawlCommand: CRAWL_COMMAND,
			evalCommand: EVAL_COMMAND,
			environment: `${describeMachine()}; ${SETUP}`,
			note,
			...(failure === undefined ? {} : { failure }),
			crawlRaw: CRAWL_RAW,
			eventRaw: EVENT_RAW,
		},
	});
	mkdirSync(join(root, 'docs/evidence'), { recursive: true });
	writeFileSync(join(root, CRAWL_RAW), crawlText);
	writeFileSync(join(root, EVENT_RAW), `${eventLine}\n`);
	writeFileSync(join(root, MEASUREMENTS), `${JSON.stringify(accuracy, null, '\t')}\n`);
	console.log(`recorded the ${kind} run of ${accuracy.accuracy.measuredOn} in ${MEASUREMENTS}`);
}

function parseCli(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			note: { type: 'string' },
			failure: { type: 'string' },
			crawl: { type: 'string' },
			event: { type: 'string' },
		},
	});
}

function main(argv: string[]) {
	const { values, positionals } = parseCli(argv);
	const [command, kind] = positionals;
	if (command === 'record') record(z.parse(z.enum(['real', 'fixture']), kind), values);
	else if (command === 'render') render();
	else if (command === 'check') {
		const data = readMeasurements();
		const raw = readRaw(data);
		const problems = checkRun(data.accuracy, raw);
		if (readmeBlock(readFileSync(join(root, README), 'utf8')) !== `\n\n${renderFragment(data, raw)}\n`) {
			problems.push(`${README} is stale`);
		}
		for (const problem of problems) console.error(`${problem}. Run: node scripts/evidence.ts render`);
		if (problems.length > 0) process.exitCode = 1;
	} else {
		console.error(
			'usage: evidence.ts record <real|fixture> --crawl F --event F --note N [--failure F] | render | check',
		);
		process.exitCode = 2;
	}
}

if (process.argv[1]?.endsWith('evidence.ts')) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
