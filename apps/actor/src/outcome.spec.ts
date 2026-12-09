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
		['a few drifted detail pages among many records', summary({ driftedDetailPages: 2 }), false],
		[
			'exactly half the detail pages drifted',
			summary({ recordsPushed: 3, recordsInvalid: 3, driftedDetailPages: 3 }),
			false,
		],
		[
			'most detail pages drifted, though some records came through',
			summary({ recordsPushed: 2, recordsInvalid: 4, driftedDetailPages: 4 }),
			true,
		],
	])('%s', (_name, input, failed) => {
		expect(evaluateOutcome(input, false).failed).toBe(failed);
	});

	it('names partial layout drift in the status of a run that finished', () => {
		expect(evaluateOutcome(summary({ driftedDetailPages: 2 }), false).statusMessage).toMatch(
			/^Finished \(partial layout drift.*2 detail pages missing required fields/,
		);
		expect(evaluateOutcome(summary({}), false).statusMessage).toMatch(/^Finished: /);
	});

	it('never fails a run that was asked to stop', () => {
		const outcome = evaluateOutcome(summary({ recordsPushed: 0, requestsSucceeded: 0, requestsFailed: 4 }), true);
		expect(outcome.failed).toBe(false);
		expect(outcome.statusMessage).toMatch(/^Stopped early/);
	});
});
