import type { RecordedRequest } from './server.js';

// What a GCRA limiter with a burst of one guarantees: the n-th request is released no earlier than n emission
// intervals after the first. It never guarantees an upper bound, and a loaded machine delays requests, so the
// check is a lower bound on each arrival relative to the first, never a bound on a single gap or on lateness.
// The tolerance only absorbs the one-off delay of the first request (cold sockets) against the later ones.
export const FIRST_REQUEST_TOLERANCE_MS = 150;

export function arrivalsRelativeToFirst(requests: readonly RecordedRequest[]): number[] {
	const arrivals = requests.map((request) => request.atMs).toSorted((a, b) => a - b);
	const first = arrivals[0] ?? 0;
	return arrivals.map((arrival) => arrival - first);
}

/** The index of the first request that arrived before its allowed time, or undefined when none did. */
export function firstEarlyRequest(
	requests: readonly RecordedRequest[],
	emissionIntervalMs: number,
	toleranceMs = FIRST_REQUEST_TOLERANCE_MS,
): number | undefined {
	const index = arrivalsRelativeToFirst(requests).findIndex(
		(offset, position) => offset < position * emissionIntervalMs - toleranceMs,
	);
	return index === -1 ? undefined : index;
}
