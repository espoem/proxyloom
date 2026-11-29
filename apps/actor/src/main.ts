// The process entry. It installs the signal handlers before anything heavy is loaded, so a SIGTERM during start-up
// (module loading, Actor.init, input) is drained like one in the middle of a crawl instead of killing the process
// with no OUTPUT and no Actor.exit().
const abort = new AbortController();
const onSignal = (): void => {
	abort.abort();
};
process.once('SIGTERM', onSignal);
process.once('SIGINT', onSignal);

const { runActor } = await import('./actor.js');
await runActor(abort.signal);
