// The process entry. It installs the signal handlers before anything heavy is loaded, so a SIGTERM during start-up
// (module loading, Actor.init, input) is drained like one in the middle of a crawl instead of killing the process
// with no OUTPUT and no Actor.exit().
const abort = new AbortController();
// `on`, not `once`: a second signal during the drain must not fall through to the default handler and kill the run
// before Actor.exit(). abort() is idempotent.
const onSignal = (): void => {
	abort.abort();
};
process.on('SIGTERM', onSignal);
process.on('SIGINT', onSignal);

const { runActor } = await import('./actor.js');
await runActor(abort.signal);
