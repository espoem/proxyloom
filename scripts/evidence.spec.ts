import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/mini';
import {
	AccuracyEvent,
	CrawlOutput,
	END_MARKER,
	Measurements,
	START_MARKER,
	CRAWL_COMMAND,
	EVAL_COMMAND,
	SETUP,
	checkRun,
	realRunProblems,
	lastValidEvent,
	readRaw,
	readmeBlock,
	renderFragment,
	spliceReadme,
	type RawRun,
} from './evidence.ts';

const root = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const freshness = (records: number, within: number) => ({
	records,
	within_run_window: within,
	under_one_hour: records - within,
	under_one_day: 0,
	older: 0,
	within_run_window_share: records === 0 ? null : within / records,
});
const sha = `sha256:${'a'.repeat(64)}`;
const truth = (url: string) => ({ url, retrieved_at: '2026-01-02T03:04:05Z', sha256: sha, size_bytes: 28_533_995 });
const event: AccuracyEvent = {
	type: 'cz.espoem.proxyloom.accuracy.evaluated.v1',
	data: {
		run_id: 'test-run',
		run_date: '2026-01-02',
		sources: {
			nrpzs: {
				ground_truth_keys: 41_190,
				matched_keys: 2,
				missing_keys: 41_188,
				extra_keys: 0,
				completeness: 2 / 41_190,
				rejected_truth_rows: 9,
				field_accuracy: { name: 0.5, 'address.region': 1 },
				freshness: freshness(2, 1),
			},
			ema: {
				ground_truth_keys: 0,
				matched_keys: 0,
				missing_keys: 0,
				extra_keys: 0,
				completeness: null,
				rejected_truth_rows: 0,
				field_accuracy: {},
				freshness: freshness(0, 0),
			},
		},
		ground_truth: { nrpzs: truth('https://nrpzs.example/a.csv'), ema: truth('https://ema.example/b.xlsx') },
	},
};
const crawl: CrawlOutput = {
	recordsPushed: 2,
	recordsInvalid: 1,
	requestsSucceeded: 1_234,
	requestsFailed: 0,
	ema: { recordsPushed: 0, recordsInvalid: 0, requestsSucceeded: 1, requestsFailed: 2 },
};
const raw: RawRun = { crawl, event };
const run = {
	kind: 'real' as const,
	measuredOn: '2026-01-02',
	crawlCommand: 'crawl cmd',
	evalCommand: 'eval cmd',
	environment: 'a test machine',
	note: 'A note about the run.',
	crawlRaw: 'docs/evidence/crawl-raw.json',
	eventRaw: 'docs/evidence/accuracy-raw.json',
};
const data: Measurements = { accuracy: run };

const bad = (patch: object) => z.safeParse(Measurements, { accuracy: { ...run, ...patch } }).success;
const withSource = (patch: object) => {
	const next = structuredClone(event);
	Object.assign(next.data.sources.nrpzs, patch);
	return z.safeParse(AccuracyEvent, next).success;
};

describe('renderFragment', () => {
	const fragment = renderFragment(data, raw);

	it('states the date, the commands, the environment and the note of the run', () => {
		expect(fragment).toContain('#### Real run against the live NRPZS and EMA sites, 2026-01-02');
		expect(fragment).toContain(
			'Crawl: `crawl cmd`. Evaluation: `eval cmd`. Environment: a test machine. Run `test-run`.',
		);
		expect(fragment).toContain('A note about the run.');
		expect(fragment).toContain('[crawl OUTPUT](docs/evidence/crawl-raw.json)');
		expect(fragment).toContain('[accuracy.evaluated.v1 event](docs/evidence/accuracy-raw.json)');
	});

	it('shows counts with the matched keys beside a share that rounds to 0.0%', () => {
		expect(fragment).toMatch(/\| NRPZS\s+\| 41,190\s+\| 9\s+\| 2\s+\| 0\.0%\s+\|/);
		expect(fragment).toMatch(/\| 1,234\s+\| 0\s+\| 2\s+\| 1\s+\|/);
	});

	it('renders a null as n/a and never as 0.0% or NaN', () => {
		expect(fragment).toMatch(/\| EMA\s+\| 0\s+\| 0\s+\| 0\s+\| n\/a\s+\| n\/a\s+\| n\/a \(0 of 0\)\s+\|/);
		expect(fragment).not.toMatch(/NaN|undefined|null/);
	});

	it('lists the fields in a fixed order', () => {
		expect(fragment).toContain('address.region: 100.0%, name: 50.0%');
	});

	it('says what was not measured', () => {
		expect(fragment).toContain('### Not measured');
		expect(fragment).toMatch(/Ingest-to-upserted latency\s+\| not measured/);
	});

	it('is a Markdown table padded the way oxfmt pads it', () => {
		const lines = fragment.split('\n').filter((line) => line.startsWith('| Source'));
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) expect(line).toMatch(/^\| \S.*\S \|$/);
	});

	it('omits the EMA crawl row when the OUTPUT has no EMA block', () => {
		const { ema: _ema, ...nrpzsOnly } = crawl;
		expect(renderFragment(data, { crawl: nrpzsOnly, event })).not.toMatch(/\| EMA\s+\| 1\s+\|/);
	});
});

describe('a fixture run', () => {
	const fixture = { ...run, kind: 'fixture' as const, failure: 'nrpzs.uzis.cz refused the crawl with 403' };

	it('is labelled as a fixture and says why', () => {
		const fragment = renderFragment({ accuracy: fixture }, raw);
		expect(fragment).toContain('#### Fixture run (the fixture site, not a live Source), 2026-01-02');
		expect(fragment).toContain('Why a fixture: nrpzs.uzis.cz refused the crawl with 403.');
		expect(fragment).not.toContain('Real run');
	});

	it('needs a failure, and a real run must not have one', () => {
		expect(z.safeParse(Measurements, { accuracy: { ...run, kind: 'fixture' } }).success).toBe(false);
		expect(z.safeParse(Measurements, { accuracy: { ...run, failure: 'x' } }).success).toBe(false);
		expect(z.safeParse(Measurements, { accuracy: fixture }).success).toBe(true);
	});

	it('does not claim a live Source in a real run heading', () => {
		expect(renderFragment(data, raw)).toContain('#### Real run against the live NRPZS and EMA sites, 2026-01-02');
		expect(renderFragment(data, raw)).not.toContain('Why a fixture');
	});
});

describe('the README block', () => {
	const readme = `before\n${START_MARKER}\nold\n${END_MARKER}\nafter\n`;

	it('replaces only what lies between the markers and reads it back', () => {
		const next = spliceReadme(readme, 'new text');
		expect(next).toBe(`before\n${START_MARKER}\n\nnew text\n${END_MARKER}\nafter\n`);
		expect(readmeBlock(next)).toBe('\n\nnew text\n');
	});

	it.each([
		['no markers', 'nothing'],
		['an end before the start', `${END_MARKER}\n${START_MARKER}`],
		['one marker', START_MARKER],
	])('refuses a README with %s', (_name, text) => {
		expect(() => spliceReadme(text, 'x')).toThrow(/needs/);
		expect(() => readmeBlock(text)).toThrow(/needs/);
	});
});

describe('lastValidEvent', () => {
	const line = JSON.stringify(event);

	it('takes the last line that is a valid event, so a partial final write does not hide the result before it', () => {
		expect(lastValidEvent(`${line}\n{"data": trunc\n`)).toEqual(line);
	});

	it('skips a last line the schema refuses, such as a share beyond what a float holds', () => {
		const refused = structuredClone(event);
		refused.data.sources.nrpzs.completeness = 2;
		expect(lastValidEvent(`${line}\n${JSON.stringify(refused)}\n`)).toEqual(line);
		expect(lastValidEvent(`${line}\n${JSON.stringify(event).replace('0.5,', '1e999,')}\n`)).toEqual(line);
	});

	it('skips blank lines and fails when no line is valid', () => {
		expect(lastValidEvent(`\n${line}\n\n`)).toEqual(line);
		expect(() => lastValidEvent('\n{"a": trunc\n{"a":1}\n')).toThrow(/no valid/);
	});
});

describe('checkRun', () => {
	it('accepts a consistent run', () => {
		expect(checkRun(run, raw)).toEqual([]);
	});

	it('refuses an event that is not from the measured day', () => {
		expect(checkRun({ ...run, measuredOn: '2026-01-03' }, raw)).toHaveLength(1);
	});

	it('refuses keys that do not add up', () => {
		const broken = structuredClone(event);
		broken.data.sources.nrpzs.matched_keys = 3;
		expect(checkRun(run, { crawl, event: broken })).toContainEqual(expect.stringMatching(/do not add up/));
	});
});

/** The run with one NRPZS metric edited, as `evidence check` reads it. */
const edited = (change: (source: AccuracyEvent['data']['sources']['nrpzs']) => void) => {
	const next = structuredClone(event);
	change(next.data.sources.nrpzs);
	return checkRun(run, { crawl, event: next });
};

describe('checkRun: a ratio must agree with its counts', () => {
	it('refuses a completeness edited without its counts', () => {
		expect(edited((source) => (source.completeness = 0.5))).toEqual([expect.stringMatching(/completeness/)]);
	});

	it('refuses a null completeness beside a ground truth with keys, and a number beside none', () => {
		expect(edited((source) => (source.completeness = null))).toEqual([expect.stringMatching(/completeness/)]);
		const empty = structuredClone(event);
		empty.data.sources.ema.completeness = 0;
		expect(checkRun(run, { crawl, event: empty })).toEqual([expect.stringMatching(/ema completeness/)]);
	});

	it('refuses a window share edited without its counts, and buckets that do not add up', () => {
		expect(edited((source) => (source.freshness.within_run_window_share = 0.9))).toEqual([
			expect.stringMatching(/within_run_window_share/),
		]);
		expect(edited((source) => (source.freshness.older = 5))).toEqual([expect.stringMatching(/buckets/)]);
	});

	it('refuses a field share that is no count of matched keys, and one beside no matches', () => {
		expect(edited((source) => (source.field_accuracy.name = 0.3))).toEqual([
			expect.stringMatching(/field accuracy of name/),
		]);
		const none = structuredClone(event);
		Object.assign(none.data.sources.nrpzs, { matched_keys: 0, missing_keys: 41_190, completeness: 0 });
		Object.assign(none.data.sources.nrpzs.freshness, freshness(0, 0));
		expect(checkRun(run, { crawl: { ...crawl, recordsPushed: 0 }, event: none })).toHaveLength(2);
	});

	it('refuses a ratio edited in the committed raw event', () => {
		const committed = z.parse(Measurements, JSON.parse(read('docs/evidence/measurements.json')));
		const committedRaw = readRaw(committed);
		committedRaw.event.data.sources.nrpzs.completeness = 0.5;
		expect(checkRun(committed.accuracy, committedRaw)).toEqual([expect.stringMatching(/completeness/)]);
	});
});

describe('checkRun: the two raw files tell one story', () => {
	const full = structuredClone(event);
	Object.assign(full.data.sources.nrpzs, { matched_keys: 41_190, missing_keys: 0, completeness: 1 });
	Object.assign(full.data.sources.nrpzs.freshness, freshness(41_190, 41_190));
	for (const name of Object.keys(full.data.sources.nrpzs.field_accuracy))
		full.data.sources.nrpzs.field_accuracy[name] = 1;

	it('refuses an event that matches more records than the crawl pushed, though its ratios agree with its own counts', () => {
		const problems = checkRun(run, { crawl, event: full });
		expect(problems).toContainEqual(expect.stringMatching(/nrpzs matched 41190 keys but the crawl pushed 2/));
		expect(problems).toContainEqual(
			expect.stringMatching(/nrpzs has 41190 records in the run window but the crawl pushed 2/),
		);
	});

	it('refuses a real run whose OUTPUT crawled nothing or only one Source', () => {
		expect(realRunProblems({ ...crawl, requestsSucceeded: 0, requestsFailed: 0 }, 'crawl.json')).toEqual([
			'crawl.json: NRPZS made no request',
		]);
		expect(realRunProblems({ ...crawl, ema: undefined }, 'crawl.json')).toEqual([
			'crawl.json: the OUTPUT has no EMA block',
		]);
		expect(
			realRunProblems({ ...crawl, ema: { ...crawl.ema!, requestsSucceeded: 0, requestsFailed: 0 } }, 'crawl.json'),
		).toEqual(['crawl.json: EMA made no request']);
		expect(realRunProblems(crawl, 'crawl.json')).toEqual([]);
	});

	it('applies the real-run rule to the data entry, and not to a fixture run', () => {
		const noEma = { crawl: { ...crawl, ema: undefined }, event };
		expect(checkRun(run, noEma)).toContainEqual(expect.stringMatching(/no EMA block/));
		expect(checkRun({ ...run, kind: 'fixture', failure: 'down' }, noEma)).toEqual([]);
	});
});

describe('checkRun: records pushed must reach the evaluated database', () => {
	it('refuses a crawl that pushed records into an empty database', () => {
		const problems = checkRun(run, {
			crawl: { ...crawl, recordsPushed: 3 },
			event: {
				...event,
				data: {
					...event.data,
					sources: { ...event.data.sources, nrpzs: { ...event.data.sources.nrpzs, freshness: freshness(0, 0) } },
				},
			},
		});
		expect(problems).toEqual([
			expect.stringMatching(/nrpzs records were pushed but the evaluated database holds none/),
		]);
	});

	it('accepts a crawl that pushed nothing into an empty database, as the committed run did', () => {
		const empty = structuredClone(event);
		Object.assign(empty.data.sources.nrpzs, {
			matched_keys: 0,
			missing_keys: 41_190,
			completeness: 0,
			field_accuracy: { name: null },
			freshness: freshness(0, 0),
		});
		expect(checkRun(run, { crawl: { ...crawl, recordsPushed: 0 }, event: empty })).toEqual([]);
	});
});

describe('the data schema refuses hostile input', () => {
	it('accepts the run it was built from', () => {
		expect(bad({})).toBe(true);
	});

	it.each([
		['a trailing newline', 'text\n'],
		['a C0 control', 'te\u0001xt'],
		['a DEL', 'te\u007fxt'],
		['a C1 control', 'te\u0085xt'],
		['a table cell separator', 'te|xt'],
		['a backtick', 'te`xt'],
		['an angle bracket', 'te<xt'],
		['a closing angle bracket', 'te>xt'],
		['whitespace only', '   '],
		['leading whitespace', ' text'],
		['trailing whitespace', 'text '],
		['an empty string', ''],
	])('refuses a note, command or environment with %s', (_name, text) => {
		for (const field of ['note', 'crawlCommand', 'evalCommand', 'environment'])
			expect(bad({ [field]: text })).toBe(false);
	});

	it.each([
		['a trailing newline', '2026-01-02\n'],
		['a time', '2026-01-02T00:00:00Z'],
		['a short year', '26-01-02'],
		['an empty string', ''],
	])('refuses a date with %s', (_name, measuredOn) => {
		expect(bad({ measuredOn })).toBe(false);
	});

	it.each([
		['a parent directory', 'docs/evidence/../secret.json'],
		['an absolute path', '/etc/passwd'],
		['another directory', 'docs/other/x.json'],
		['a nested file', 'docs/evidence/sub/x.json'],
		['a trailing newline', 'docs/evidence/x.json\n'],
		['another extension', 'docs/evidence/x.txt'],
	])('refuses a raw path with %s', (_name, path) => {
		expect(bad({ crawlRaw: path })).toBe(false);
		expect(bad({ eventRaw: path })).toBe(false);
	});

	it.each([
		['a share above 1', { completeness: 1.5 }],
		['a negative share', { completeness: -0.1 }],
		['NaN', { completeness: Number.NaN }],
		['Infinity', { completeness: Number.POSITIVE_INFINITY }],
		['a string', { completeness: '0.5' }],
		['a negative count', { matched_keys: -1 }],
		['a fractional count', { matched_keys: 1.5 }],
		['a missing share', { completeness: undefined }],
	])('refuses an event with %s', (_name, patch) => {
		expect(withSource(patch)).toBe(false);
	});

	it('refuses an event of another type, a bad digest and a bad URL', () => {
		expect(z.safeParse(AccuracyEvent, { ...event, type: 'x' }).success).toBe(false);
		const digest = structuredClone(event);
		digest.data.ground_truth.nrpzs.sha256 = 'sha256:ABC';
		expect(z.safeParse(AccuracyEvent, digest).success).toBe(false);
		const url = structuredClone(event);
		url.data.ground_truth.ema.url = 'ftp://ema.example/b.xlsx';
		expect(z.safeParse(AccuracyEvent, url).success).toBe(false);
	});

	it('keeps a field of the OUTPUT it does not render, such as the robots.txt skips', () => {
		const output = { ...crawl, skippedByRobots: ['https://x.example/a'], ema: { ...crawl.ema!, skippedByRobots: [] } };
		expect(z.parse(CrawlOutput, output)).toEqual(output);
	});

	it('refuses an OUTPUT with a negative or fractional count', () => {
		expect(z.safeParse(CrawlOutput, { ...crawl, recordsPushed: -1 }).success).toBe(false);
		expect(z.safeParse(CrawlOutput, { ...crawl, requestsFailed: 0.5 }).success).toBe(false);
	});
});

describe('the committed evidence', () => {
	const committed = z.parse(Measurements, JSON.parse(read('docs/evidence/measurements.json')));
	const committedRaw = readRaw(committed);

	it('keeps the robots.txt evidence of the Actor OUTPUT in the raw crawl file', () => {
		expect(committedRaw.crawl).toHaveProperty('skippedByRobots', []);
		expect(committedRaw.crawl.ema).toHaveProperty('skippedByRobots', []);
	});

	it('is consistent with its raw files', () => {
		expect(checkRun(committed.accuracy, committedRaw)).toEqual([]);
	});

	it('is what the README block shows, so a number cannot be edited by hand', () => {
		expect(readmeBlock(read('README.md'))).toBe(`\n\n${renderFragment(committed, committedRaw)}\n`);
	});

	it('shows no figure that is not in a raw file', () => {
		// Every number of the block outside a date, a time, a hash and a run name comes from the raw files.
		const { environment, note, crawlCommand, evalCommand } = committed.accuracy;
		// The prose of the data entry is text; its figures (versions, limits) are not measurements.
		const shown = [environment, note, crawlCommand, evalCommand]
			.reduce((block, text) => block.replace(text, ''), readmeBlock(read('README.md')))
			.replaceAll(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?/g, '')
			.replaceAll(/sha256:[0-9a-f]+/g, '')
			.replaceAll(/ADR \d+|\(docs\/[^)]*\)|`[^`]*`|https:\/\/[^\s>]+|\[[^\]]*\]/g, '')
			.match(/\d[\d,]*(?:\.\d+)?/g)!;
		const rawNumbers = new Set(
			[JSON.stringify(committedRaw.crawl), JSON.stringify(committedRaw.event)]
				.join(' ')
				.match(/\d+(?:\.\d+)?/g)!
				.map(Number),
		);
		const sizes = Object.values(committedRaw.event.data.ground_truth).map((file) =>
			(file.size_bytes / 1_000_000).toFixed(1),
		);
		const percents = JSON.stringify(committedRaw.event)
			.match(/\d+(?:\.\d+)?(?:e-?\d+)?/g)!
			.map((value) => (Number(value) * 100).toFixed(1));
		const unknown = shown.filter((token) => {
			const value = token.replaceAll(',', '');
			return !rawNumbers.has(Number(value)) && !sizes.includes(value) && !percents.includes(value);
		});
		expect(unknown).toEqual([]);
	});

	it('records the commands the local runbook spells, as written', () => {
		const runbook = read('docs/runbooks/local.md');
		expect(committed.accuracy.crawlCommand).toBe(CRAWL_COMMAND);
		expect(committed.accuracy.evalCommand).toBe(EVAL_COMMAND);
		expect(runbook).toContain(CRAWL_COMMAND);
		expect(runbook).toContain(EVAL_COMMAND);
		expect(committed.accuracy.environment).toContain(SETUP);
		for (const pinned of ['postgres:18.7-alpine', 'floci/floci:2.5.0', 'apify-cli@1.14.0'])
			expect(runbook).toContain(pinned);
	});
});
