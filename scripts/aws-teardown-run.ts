// The teardown of one stack: snapshot the database, delete the stack, then sweep what a stack delete leaves behind.
// Every call goes through a Backend, so the order, the retries and the idempotence are tested without AWS
// (aws-teardown-run.spec.ts) and the same code runs against floci and the real account (aws-teardown.ts).
import {
	classifyAwsError,
	managedFromTagged,
	planLeftovers,
	stillDue,
	snapshotIdentifier,
	stageOf,
	type LeftoverAction,
	type ManagedArns,
	type StackSummary,
	type TaggedResource,
} from './aws-teardown-core.ts';

export interface DatabaseState {
	status: string;
}

export interface Backend {
	describeStack(name: string): Promise<(StackSummary & { createdAt: Date }) | undefined>;
	describeDatabase(identifier: string): Promise<DatabaseState | undefined>;
	describeSnapshot(identifier: string): Promise<{ status: string } | undefined>;
	createSnapshot(databaseIdentifier: string, snapshotIdentifier: string): Promise<void>;
	deleteStack(name: string): Promise<void>;
	/** Which of the recorded ARNs still exist. */
	inspectManaged(recorded: ManagedArns): Promise<{ existing: Set<string> }>;
	deleteLeftover(action: LeftoverAction): Promise<void>;
	/** ARNs of the log groups whose name starts with `prefix`: what CDK's own custom-resource functions leave behind. */
	strayLogGroups(prefix: string): Promise<string[]>;
	/** Every sweepable resource (security groups) tagged `project=proxyloom`. */
	taggedResources(): Promise<TaggedResource[]>;
	/**
	 * Network interfaces Lambda left `available` after the stack's VPC functions were deleted (described
	 * `AWS Lambda VPC ENI-<stack>-…`). Lambda removes them itself, but not always before the teardown gives up.
	 */
	detachedFunctionInterfaces(stack: string): Promise<string[]>;
	deleteNetworkInterface(id: string): Promise<void>;
	/** The physical ids of the resources the stack itself owns (CloudFormation deletes those, never the sweep). */
	stackResourceIds(name: string): Promise<Set<string>>;
}

export interface Clock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

/**
 * The run used up its budget (the role session lasts an hour) or the session expired. Nothing is broken: every step is
 * idempotent, so the next pass, or the next hourly run, continues where this one stopped.
 */
export class SessionBudgetError extends Error {
	constructor(what: string) {
		super(`Paused while waiting for ${what}: the session budget is used up`);
		this.name = 'SessionBudgetError';
	}
}

/** AWS errors that mean the credentials ended, not that the call was wrong. */
const EXPIRED_SESSION = /^(ExpiredToken|ExpiredTokenException|RequestExpired)$/;
/** The exit code of a pass that paused: the workflow goes on with fresh credentials (EX_TEMPFAIL). */
export const PAUSED_EXIT_CODE = 75;
export const isPause = (error: unknown): boolean =>
	error instanceof SessionBudgetError || (error instanceof Error && EXPIRED_SESSION.test(error.name));

export interface RunOptions {
	dryRun: boolean;
	/** The instant (clock time) after which no wait goes on: the session behind the credentials is about to end. */
	budgetEndsAt?: number;
	/** The longest any one wait (snapshot, stack delete, leftovers) may take. */
	deadlineMs: number;
	pollMs: number;
	/** How long to wait before the next delete of a stack that ended in DELETE_FAILED (a VPC function's interfaces drain). */
	retryPauseMs: number;
	/** `--expired`: before each destructive step the stack is described again and left alone if it is no longer due. */
	requireDue?: boolean;
	clock: Clock;
	log: (line: string) => void;
}

export interface StackReport {
	stack: string;
	snapshot: string | undefined;
	stackDeleted: boolean;
	leftoversDeleted: LeftoverAction[];
	/** What a dry run would delete; empty in a real run. */
	leftoversPlanned: LeftoverAction[];
	leftoversRemaining: LeftoverAction[];
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : String(error));

/** Polls `check` until it returns a value, or throws at the deadline. */
async function waitFor<T>(what: string, check: () => Promise<T | undefined>, o: RunOptions): Promise<T> {
	const stop = o.clock.now() + o.deadlineMs;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (o.budgetEndsAt !== undefined && o.clock.now() >= o.budgetEndsAt) throw new SessionBudgetError(what);
		if (o.clock.now() >= stop) throw new Error(`Timed out waiting for ${what}`);
		await o.clock.sleep(o.pollMs);
	}
}

/** Runs `call`, retrying while AWS says the resource is busy; a missing resource counts as done. */
async function retrying(what: string, call: () => Promise<void>, o: RunOptions): Promise<void> {
	await waitFor(
		what,
		async () => {
			try {
				await call();
				return true;
			} catch (error) {
				const verdict = classifyAwsError(errorName(error));
				if (verdict === 'done') return true;
				if (verdict === 'retry') return undefined;
				throw error;
			}
		},
		o,
	);
}

async function snapshotDatabase(
	backend: Backend,
	stack: StackSummary & { createdAt: Date },
	o: RunOptions,
): Promise<string | undefined> {
	const identifier = stack.outputs['DatabaseInstanceIdentifier'];
	if (!identifier) return undefined;
	if (!(await backend.describeDatabase(identifier))) {
		o.log(`${stack.name}: database ${identifier} is already gone`);
		return undefined;
	}
	const snapshot = snapshotIdentifier(stack, stack.createdAt);
	if (!(await backend.describeSnapshot(snapshot))) {
		if (o.dryRun) {
			o.log(`${stack.name}: would snapshot ${identifier} as ${snapshot}`);
			return snapshot;
		}
		o.log(`${stack.name}: snapshotting ${identifier} as ${snapshot}`);
		await retrying(
			`the database ${identifier} to accept a snapshot`,
			async () => {
				try {
					await backend.createSnapshot(identifier, snapshot);
				} catch (error) {
					// A concurrent run made it first: that one is ours too.
					if (errorName(error) !== 'DBSnapshotAlreadyExistsFault') throw error;
				}
			},
			o,
		);
	}
	if (o.dryRun) return snapshot;
	await waitFor(
		`snapshot ${snapshot}`,
		async () => {
			const state = await backend.describeSnapshot(snapshot);
			if (state?.status === 'failed') throw new Error(`Snapshot ${snapshot} failed; the database is kept`);
			return state?.status === 'available' ? true : undefined;
		},
		o,
	);
	o.log(`${stack.name}: snapshot ${snapshot} is available`);
	return snapshot;
}

/**
 * Deletes what the plan says, until nothing is left or the deadline passes. A delete AWS refuses outright (the role may
 * not touch an untagged resource, say) is logged and left in `remaining`, and the others are still tried: one refusal
 * must not leave the rest of a billed set standing.
 */
async function removeLeftovers(backend: Backend, recorded: ManagedArns, stack: string, o: RunOptions) {
	const deleted: LeftoverAction[] = [];
	const refused = new Map<string, LeftoverAction>();
	const stop = o.clock.now() + o.deadlineMs;
	for (;;) {
		const { existing } = await backend.inspectManaged(recorded);
		const plan = planLeftovers(recorded, existing);
		if (o.dryRun) return { deleted, planned: plan.actions, remaining: [] };
		const todo = plan.actions.filter((action) => !refused.has(action.arn));
		if (todo.length === 0) return { deleted, planned: [], remaining: [...refused.values()] };
		for (const action of todo) {
			try {
				await backend.deleteLeftover(action);
				deleted.push(action);
				o.log(`${stack}: deleted ${action.kind} ${action.arn}`);
			} catch (error) {
				if (isPause(error)) throw error;
				if (classifyAwsError(errorName(error)) !== 'fail') continue;
				refused.set(action.arn, action);
				o.log(`${stack}: ${errorName(error)} deleting ${action.kind} ${action.arn}; left for the runbook`);
			}
		}
		// A security group is still in use while Lambda drains the interfaces of a deleted function: look again after a pause.
		if (o.budgetEndsAt !== undefined && o.clock.now() >= o.budgetEndsAt)
			throw new SessionBudgetError(`${stack} leftovers`);
		if (o.clock.now() >= stop) return { deleted, planned: [], remaining: [...todo, ...refused.values()] };
		await o.clock.sleep(o.pollMs);
	}
}

/** Log groups no template declares: CDK's own custom-resource functions, and the groups of the functions of the stack. */
async function strayGroups(backend: Backend, name: string): Promise<string[]> {
	const found = await Promise.all(
		[`/aws/lambda/${name}-`, `/proxyloom/${name}/`].map((prefix) => backend.strayLogGroups(prefix)),
	);
	return found.flat();
}

/** What to sweep for one stack: the security groups found by tag, minus the stack's own, and the log groups by prefix. */
async function discover(backend: Backend, name: string, own: ReadonlySet<string>): Promise<ManagedArns> {
	const stage = stageOf(name);
	const tagged = stage ? managedFromTagged(await backend.taggedResources(), stage, own) : emptyManaged();
	return { securityGroups: tagged.securityGroups, logGroups: [...new Set(await strayGroups(backend, name))] };
}

const emptyManaged = (): ManagedArns => ({ securityGroups: [], logGroups: [] });

/**
 * What the process reports after every stack was handled: a leftover that remains fails the run and prints as a
 * warning. A dry run lists what it would delete in `leftoversPlanned` and never fails for it.
 */
export function outcomeOf(reports: readonly StackReport[]): { failed: boolean; warnings: string[] } {
	const warnings = reports.flatMap((report) =>
		report.leftoversRemaining.map((left) => `WARNING ${report.stack}: left in place, ${left.kind} ${left.arn}`),
	);
	return { failed: warnings.length > 0, warnings };
}

const MAX_DELETE_ATTEMPTS = 3;

/** Waits for the delete to end. DELETE_FAILED is a result, not an error: the caller sweeps and tries again. */
async function waitForDeletion(backend: Backend, name: string, o: RunOptions): Promise<'deleted' | 'failed'> {
	return waitFor(
		`${name} to be deleted`,
		async () => {
			const state = await backend.describeStack(name);
			if (!state || state.status === 'DELETE_COMPLETE') return 'deleted' as const;
			if (state.status === 'DELETE_FAILED') return 'failed' as const;
			return undefined;
		},
		o,
	);
}

/** True when the run may go on with the stack: an explicit request always may, an expiry run only while it is still due. */
async function stillDueOrExplicit(backend: Backend, name: string, o: RunOptions): Promise<boolean> {
	if (!o.requireDue) return true;
	const fresh = await backend.describeStack(name);
	return !fresh || stillDue(fresh, new Date(o.clock.now()));
}

function skipped(report: StackReport, name: string, o: RunOptions): StackReport {
	o.log(`${name}: a deploy took the stack or moved its expiry; leaving it alone (the next run looks again)`);
	return report;
}

/**
 * Tears one stack down. Safe to run twice and to run twice at once: every step first looks at what exists, treats
 * "already gone" as done, and the snapshot name is fixed by the deployment, so two runs make one snapshot.
 *
 * The database is snapshotted first (a stack delete drops it). The stack's delete can end in DELETE_FAILED while Lambda
 * still holds the network interfaces of a deleted VPC function, which blocks the subnets and security groups; the run
 * then sweeps what is tagged for the stack, waits `retryPauseMs` and deletes again, up to MAX_DELETE_ATTEMPTS times. A
 * stack that is already gone is still swept, by tag, so an interrupted run or a deploy that never finished cannot
 * leave a billed resource behind.
 */
export async function tearDownStack(backend: Backend, name: string, o: RunOptions): Promise<StackReport> {
	const report: StackReport = {
		stack: name,
		snapshot: undefined,
		stackDeleted: false,
		leftoversDeleted: [],
		leftoversPlanned: [],
		leftoversRemaining: [],
	};
	const sweep = async (recorded: ManagedArns) => {
		const leftovers = await removeLeftovers(backend, recorded, name, o);
		report.leftoversDeleted.push(...leftovers.deleted);
		report.leftoversPlanned = leftovers.planned;
		report.leftoversRemaining = leftovers.remaining;
	};
	const stack = await backend.describeStack(name);
	if (!stack) {
		o.log(`${name}: no such stack (already deleted); sweeping what is tagged for it`);
		report.stackDeleted = true;
		await sweep(await discover(backend, name, new Set()));
		return report;
	}
	const own = await backend.stackResourceIds(name);
	if (!(await stillDueOrExplicit(backend, name, o))) return skipped(report, name, o);
	report.snapshot = await snapshotDatabase(backend, stack, o);
	if (o.dryRun) {
		const recorded = await discover(backend, name, own);
		o.log(`${name}: would delete the stack, then sweep ${Object.values(recorded).flat().length} leftover(s)`);
		await sweep(recorded);
		return report;
	}
	let failedAlready = stack.status === 'DELETE_FAILED';
	for (let attempt = 1; ; attempt++) {
		if (!failedAlready) {
			// The snapshot took minutes: a deploy may have started on the stack meanwhile (the lock holds for the whole run).
			if (!(await stillDueOrExplicit(backend, name, o))) return skipped(report, name, o);
			await waitFor(
				`${name} to leave its in-progress state`,
				async () => {
					const state = await backend.describeStack(name);
					return !state || !state.status.endsWith('_IN_PROGRESS') || state.status === 'DELETE_IN_PROGRESS'
						? true
						: undefined;
				},
				o,
			);
			if (!(await stillDueOrExplicit(backend, name, o))) return skipped(report, name, o);
			o.log(`${name}: deleting the stack${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
			await backend.deleteStack(name);
		}
		const result = failedAlready ? 'failed' : await waitForDeletion(backend, name, o);
		if (result === 'deleted') break;
		if (attempt >= MAX_DELETE_ATTEMPTS)
			throw new Error(`${name}: the stack delete failed (DELETE_FAILED) ${attempt} times; see the runbook`);
		o.log(`${name}: the stack delete failed; sweeping what holds its network, then retrying`);
		if (!(await stillDueOrExplicit(backend, name, o))) return skipped(report, name, o);
		for (const id of await backend.detachedFunctionInterfaces(name)) {
			await backend.deleteNetworkInterface(id);
			o.log(`${name}: deleted the detached Lambda network interface ${id}`);
		}
		await sweep(await discover(backend, name, own));
		await o.clock.sleep(o.retryPauseMs);
		failedAlready = false;
	}
	report.stackDeleted = true;
	// The stack is gone, and a deploy may have recreated it (the tags are the same): its groups are not leftovers.
	if (!(await stillDueOrExplicit(backend, name, o))) return skipped(report, name, o);
	await sweep(await discover(backend, name, own));
	return report;
}
