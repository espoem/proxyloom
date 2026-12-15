export interface CrawlSummary {
	readonly recordsPushed: number;
	readonly recordsInvalid: number;
	readonly requestsSucceeded: number;
	readonly requestsFailed: number;
	readonly skippedByRobots: readonly string[];
	readonly emptyListPages: number;
	readonly driftedDetailPages: number;
	readonly rateLimited: boolean;
}

/** A run fails when more than this share of its requests failed after their retries. */
const MAX_FAILURE_RATIO = 0.5;

/** A run fails when more than this share of the detail pages it read missed required fields. */
const MAX_DRIFT_RATIO = 0.2;

/** Below this many detail pages a share means little, so any page that missed required fields fails the run. */
const MIN_PAGES_FOR_RATIO = 5;

interface RunOutcome {
	readonly failed: boolean;
	readonly statusMessage: string;
}

/**
 * Decides whether a finished crawl counts as a failed run, so a total outage does not end as a green run with an
 * empty dataset. A run fails when no page was fetched at all (an upstream outage makes the robots.txt fetch fail with
 * a 5xx, which RFC 9309 reads as "disallow everything", so a total outage can end with zero requests), or when a list page linked no detail page (the layout drifted), or when requests
 * failed and either nothing was pushed or the failure ratio is above `MAX_FAILURE_RATIO`, or when no record was
 * valid, or when any detail page missed required fields among fewer than 5, or more than 20% of them did. A run that
 * was asked to stop is never a failure.
 */
export function evaluateOutcome(summary: CrawlSummary, stopped: boolean): RunOutcome {
	const { recordsPushed, recordsInvalid, requestsFailed, requestsSucceeded, emptyListPages, driftedDetailPages } =
		summary;
	const totals = `${recordsPushed} records pushed, ${recordsInvalid} invalid, ${requestsFailed} of ${requestsFailed + requestsSucceeded} requests failed, ${emptyListPages} list pages without links, ${driftedDetailPages} detail pages missing required fields`;
	if (stopped) {
		return { failed: false, statusMessage: `Stopped early: ${totals}` };
	}
	if (summary.rateLimited) {
		return {
			failed: true,
			statusMessage: `Failed: the Source answered 429 Too Many Requests and the crawl stopped; ${totals}`,
		};
	}
	if (requestsSucceeded === 0) {
		return {
			failed: true,
			statusMessage: `Failed: no page was fetched (the start URL is disallowed by robots.txt or the proxy is down); ${totals}`,
		};
	}
	if (emptyListPages > 0) {
		return { failed: true, statusMessage: `Failed: layout drift, a list page linked no detail page; ${totals}` };
	}
	if (driftedDetailPages > 0 && recordsPushed === 0) {
		return { failed: true, statusMessage: `Failed: layout drift, no detail page had its required fields; ${totals}` };
	}
	if (recordsPushed === 0) {
		return { failed: true, statusMessage: `Failed: no valid record; ${totals}` };
	}
	// Some detail pages drifted and others did not: a layout variant changed. Few pages read give no ratio to trust, so
	// any drift among fewer than `MIN_PAGES_FOR_RATIO` fails; from there on more than `MAX_DRIFT_RATIO` fails.
	const detailPages = recordsPushed + recordsInvalid;
	if (
		driftedDetailPages > 0 &&
		(detailPages < MIN_PAGES_FOR_RATIO || driftedDetailPages / detailPages > MAX_DRIFT_RATIO)
	) {
		return {
			failed: true,
			statusMessage: `Failed: layout drift, ${driftedDetailPages} of ${detailPages} detail pages missed required fields; ${totals}`,
		};
	}
	const total = requestsFailed + requestsSucceeded;
	const ratioExceeded = requestsFailed / total > MAX_FAILURE_RATIO;
	if (requestsFailed > 0 && (recordsPushed === 0 || ratioExceeded)) {
		return { failed: true, statusMessage: `Failed: ${totals}` };
	}
	const drift =
		driftedDetailPages > 0
			? ` (partial layout drift: ${driftedDetailPages} of ${detailPages} detail pages, see the Layout drift warnings)`
			: '';
	return { failed: false, statusMessage: `Finished${drift}: ${totals}` };
}
