export interface Clock {
	now(): number;
}

export const systemClock: Clock = {
	now: () => Date.now(),
};

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export const systemSleep: SleepFn = (ms, signal) => {
	if (ms <= 0) {
		return Promise.resolve();
	}
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		timer.unref();
		signal?.addEventListener('abort', onAbort, { once: true });
	});
};

export type RandomFn = () => number;
