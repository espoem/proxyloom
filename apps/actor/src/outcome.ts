import type { CrawlSummary } from './crawler.js';

/** A run fails when more than this share of its requests failed after their retries. */
export const MAX_FAILURE_RATIO = 0.5;

export interface RunOutcome {
	readonly failed: boolean;
	readonly statusMessage: string;
}

/**
 * Decides whether a finished crawl counts as a failed run, so a total outage does not end as a green run with an
 * empty dataset. A run fails when no page was fetched at all (an upstream outage makes the robots.txt fetch fail with
 * a 5xx, which RFC 9309 reads as "disallow everything", so a total outage can end with zero requests), or when a list page linked no detail page (the layout drifted), or when requests
 * failed and either nothing was pushed or the failure ratio is above `MAX_FAILURE_RATIO`, or when more than that share
 * of the detail pages read missed required fields. A run that was asked to
 * stop is never a failure.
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
	// Some detail pages drifted and others did not: a layout variant changed. More than half of the pages read fails the
	// run, like the failure ratio; fewer finish, with the drift named in the status message.
	if (driftedDetailPages > 0 && driftedDetailPages / (recordsPushed + recordsInvalid) > MAX_FAILURE_RATIO) {
		return { failed: true, statusMessage: `Failed: layout drift, most detail pages missed required fields; ${totals}` };
	}
	const total = requestsFailed + requestsSucceeded;
	const ratioExceeded = requestsFailed / total > MAX_FAILURE_RATIO;
	if (requestsFailed > 0 && (recordsPushed === 0 || ratioExceeded)) {
		return { failed: true, statusMessage: `Failed: ${totals}` };
	}
	const drift = driftedDetailPages > 0 ? ' (partial layout drift: see the Layout drift warnings)' : '';
	return { failed: false, statusMessage: `Finished${drift}: ${totals}` };
}
