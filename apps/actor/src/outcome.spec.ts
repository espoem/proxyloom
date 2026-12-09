import { describe, expect, it } from 'vitest';
import type { CrawlSummary } from './crawler.js';
import { evaluateOutcome } from './outcome.js';

function summary(overrides: Partial<CrawlSummary>): CrawlSummary {
	return {
		recordsPushed: 5,
		recordsInvalid: 0,
		requestsSucceeded: 9,
		requestsFailed: 0,
		skippedByRobots: [],
		emptyListPages: 0,
		driftedDetailPages: 0,
		rateLimited: false,
		...overrides,
	};
}

describe('evaluateOutcome', () => {
	it.each([
		['a clean crawl', summary({}), false],
		['invalid records alone', summary({ recordsInvalid: 2 }), false],
		['a few failures among many successes', summary({ requestsFailed: 2, requestsSucceeded: 10 }), false],
		['every request failing', summary({ recordsPushed: 0, requestsSucceeded: 0, requestsFailed: 4 }), true],
		['no records and some failures', summary({ recordsPushed: 0, requestsSucceeded: 5, requestsFailed: 1 }), true],
		['more than half the requests failing', summary({ requestsSucceeded: 3, requestsFailed: 4 }), true],
		['exactly half the requests failing', summary({ requestsSucceeded: 4, requestsFailed: 4 }), false],
		[
			'no page fetched and nothing failed (start URL blocked by robots.txt or a 5xx robots.txt)',
			summary({ recordsPushed: 0, requestsSucceeded: 0, requestsFailed: 0 }),
			true,
		],
		['a list page that linked nothing, though records came from the others', summary({ emptyListPages: 1 }), true],
		['a Source that answered 429', summary({ rateLimited: true }), true],
		['no detail page with its required fields', summary({ recordsPushed: 0, driftedDetailPages: 3 }), true],
		[
			'a few drifted detail pages among many records',
			summary({ recordsPushed: 8, recordsInvalid: 1, driftedDetailPages: 1 }),
			false,
		],
		[
			'a run with records and fewer than 5 pages, none drifted',
			summary({ recordsPushed: 3, recordsInvalid: 1 }),
			false,
		],
		['one detail page, drifted', summary({ recordsPushed: 0, recordsInvalid: 1, driftedDetailPages: 1 }), true],
		['two detail pages, one drifted', summary({ recordsPushed: 1, recordsInvalid: 1, driftedDetailPages: 1 }), true],
		['four detail pages, one drifted', summary({ recordsPushed: 3, recordsInvalid: 1, driftedDetailPages: 1 }), true],
		[
			'five detail pages, one drifted (exactly 20%)',
			summary({ recordsPushed: 4, recordsInvalid: 1, driftedDetailPages: 1 }),
			false,
		],
		[
			'five detail pages, two drifted (40%)',
			summary({ recordsPushed: 3, recordsInvalid: 2, driftedDetailPages: 2 }),
			true,
		],
		[
			'999 detail pages, 199 drifted (19.9%)',
			summary({ recordsPushed: 800, recordsInvalid: 199, driftedDetailPages: 199 }),
			false,
		],
		[
			'999 detail pages, 200 drifted (20.02%)',
			summary({ recordsPushed: 799, recordsInvalid: 200, driftedDetailPages: 200 }),
			true,
		],
		[
			'999 detail pages, all drifted',
			summary({ recordsPushed: 0, recordsInvalid: 999, driftedDetailPages: 999 }),
			true,
		],
		['pages read but not one record valid, with no drift', summary({ recordsPushed: 0, recordsInvalid: 6 }), true],
	])('%s', (_name, input, failed) => {
		expect(evaluateOutcome(input, false).failed).toBe(failed);
	});

	it('names partial layout drift in the status of a run that finished', () => {
		const outcome = evaluateOutcome(summary({ recordsPushed: 8, recordsInvalid: 1, driftedDetailPages: 1 }), false);
		expect(outcome.failed).toBe(false);
		expect(outcome.statusMessage).toMatch(
			/^Finished \(partial layout drift: 1 of 9 detail pages.*1 detail pages missing required fields/,
		);
		expect(evaluateOutcome(summary({}), false).statusMessage).toMatch(/^Finished: /);
	});

	it('never fails a run that was asked to stop', () => {
		const outcome = evaluateOutcome(summary({ recordsPushed: 0, requestsSucceeded: 0, requestsFailed: 4 }), true);
		expect(outcome.failed).toBe(false);
		expect(outcome.statusMessage).toMatch(/^Stopped early/);
	});
});
