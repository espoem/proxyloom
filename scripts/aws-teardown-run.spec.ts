import { describe, expect, it } from 'vitest';
import {
	snapshotIdentifier,
	type LeftoverAction,
	type ManagedArns,
	type StackSummary,
	type TaggedResource,
} from './aws-teardown-core.ts';
import { isPause, outcomeOf, tearDownStack, type Backend, type Clock, type RunOptions } from './aws-teardown-run.ts';

const ACCOUNT = '111111111111';
const arn = (service: string, resource: string) => `arn:aws:${service}:eu-north-1:${ACCOUNT}:${resource}`;
const SGS = [arn('ec2', 'security-group/sg-0aaa1111'), arn('ec2', 'security-group/sg-0bbb2222')];
// The log groups the stack's functions write (infra/cdk): the accuracy evaluation adds two, in the same prefix.
const LOGS = [
	arn('logs', 'log-group:/proxyloom/proxyloom-demo/normalizer:*'),
	arn('logs', 'log-group:/proxyloom/proxyloom-demo/accuracy-stage:*'),
	arn('logs', 'log-group:/proxyloom/proxyloom-demo/accuracy-eval:*'),
];
const STRAY = arn('logs', 'log-group:/aws/lambda/proxyloom-demo-registry-CustomAutoDeleteFunction:*');
const OUTPUTS = { DatabaseInstanceIdentifier: 'proxyloom-demo-db' };
const TAGS = { project: 'proxyloom', 'expires-at': '2026-12-04T13:00:00Z' };
const tagFor = (arns: string[], stage = 'demo'): TaggedResource[] =>
	arns.map((value) => ({ arn: value, tags: { project: 'proxyloom', stage } }));

class AwsError extends Error {
	constructor(name: string) {
		super(name);
		this.name = name;
	}
}

/**
 * A small in-memory account. The stack delete finishes only after `deleteLag` polls, as the real one does, and while a
 * VPC function's network interfaces drain (`interfacesHeld`) the security groups cannot be deleted and the stack's
 * delete ends in DELETE_FAILED.
 */
class FakeAccount implements Backend {
	stack: (StackSummary & { createdAt: Date }) | undefined = {
		name: 'proxyloom-demo',
		status: 'CREATE_COMPLETE',
		tags: TAGS,
		outputs: OUTPUTS,
		createdAt: new Date('2026-12-04T12:00:00Z'),
	};
	database: { status: string } | undefined = { status: 'available' };
	snapshots = new Map<string, { status: string; polls: number }>();
	live = new Set<string>([...SGS, ...LOGS, STRAY]);
	strayPrefixes: string[] = [];
	calls: string[] = [];
	deleteLag = 2;
	private stackDeletePolls = 0;
	/** Security groups of a deleted VPC function stay busy until this many sweeps have passed. */
	interfacesHeld = 0;
	tagged: TaggedResource[] = tagFor(SGS);
	ownIds = new Set<string>();
	/** The stack delete fails (DELETE_FAILED) while the interfaces are held. */
	holdsNetwork = false;
	refuse = new Set<string>();
	/** Interfaces Lambda left `available`: the stack delete fails while any remains. */
	detached: string[] = [];

	async describeStack(name: string) {
		if (!this.stack || this.stack.name !== name) return undefined;
		if (this.stack.status === 'DELETE_IN_PROGRESS' && ++this.stackDeletePolls > this.deleteLag) {
			if ((this.holdsNetwork && this.interfacesHeld > 0) || this.detached.length > 0)
				this.stack = { ...this.stack, status: 'DELETE_FAILED' };
			else this.stack = undefined;
		}
		return this.stack;
	}
	async describeDatabase() {
		return this.database;
	}
	async describeSnapshot(id: string) {
		const snapshot = this.snapshots.get(id);
		if (snapshot && snapshot.status === 'creating' && ++snapshot.polls > 1) snapshot.status = 'available';
		return snapshot ? { status: snapshot.status } : undefined;
	}
	async createSnapshot(_db: string, id: string) {
		this.calls.push(`snapshot ${id}`);
		if (this.snapshots.has(id)) throw new AwsError('DBSnapshotAlreadyExistsFault');
		this.snapshots.set(id, { status: 'creating', polls: 0 });
	}
	async deleteStack(name: string) {
		this.calls.push(`delete-stack ${name}`);
		if (this.stack && this.stack.status !== 'DELETE_IN_PROGRESS') {
			this.stack = { ...this.stack, status: 'DELETE_IN_PROGRESS' };
			this.stackDeletePolls = 0;
			// CloudFormation removes the groups it owns, unless the interfaces still hold the network.
			if (!this.holdsNetwork) for (const gone of SGS) this.live.delete(gone);
		}
	}
	async inspectManaged(recorded: ManagedArns) {
		const all = Object.values(recorded).flat();
		return { existing: new Set(all.filter((value) => this.live.has(value))) };
	}
	async taggedResources() {
		return this.tagged.filter((resource) => this.live.has(resource.arn));
	}
	async stackResourceIds() {
		return this.ownIds;
	}
	async detachedFunctionInterfaces(stack: string) {
		this.calls.push(`list-detached ${stack}`);
		return this.detached;
	}
	async deleteNetworkInterface(id: string) {
		this.calls.push(`delete-eni ${id}`);
		this.detached = this.detached.filter((other) => other !== id);
	}
	async strayLogGroups(prefix: string) {
		this.strayPrefixes.push(prefix);
		return [...this.live].filter((value) => value === STRAY || LOGS.includes(value));
	}
	async deleteLeftover(action: LeftoverAction) {
		this.calls.push(`${action.kind} ${action.arn.split('/').pop()}`);
		if (this.refuse.has(action.arn)) throw new AwsError('AccessDenied');
		if (!this.live.has(action.arn)) throw new AwsError(`${action.kind}NotFound`);
		if (action.kind === 'security-group' && this.interfacesHeld > 0) {
			this.interfacesHeld -= 1;
			throw new AwsError('DependencyViolation');
		}
		this.live.delete(action.arn);
	}
}

function options(overrides: Partial<RunOptions> = {}): RunOptions & { lines: string[]; elapsed: () => number } {
	let time = 0;
	const lines: string[] = [];
	const clock: Clock = { now: () => time, sleep: async (ms) => void (time += ms) };
	return {
		dryRun: false,
		deadlineMs: 10 * 60_000,
		pollMs: 15_000,
		retryPauseMs: 60_000,
		clock,
		log: (line) => lines.push(line),
		lines,
		elapsed: () => time,
		...overrides,
	};
}

describe('tearDownStack', () => {
	it('snapshots first, deletes the stack, then sweeps the log groups no template declares', async () => {
		const account = new FakeAccount();
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		const order = account.calls.map((call) => call.split(' ')[0]);
		expect(order.indexOf('snapshot')).toBeLessThan(order.indexOf('delete-stack'));
		expect(report.snapshot).toBe('proxyloom-demo-20261204T130000Z');
		expect(report.stackDeleted).toBe(true);
		expect(report.leftoversDeleted.map((action) => action.kind)).toEqual(Array(4).fill('log-group'));
		expect(new Set(account.strayPrefixes)).toEqual(
			new Set(['/aws/lambda/proxyloom-demo-', '/proxyloom/proxyloom-demo/']),
		);
		expect(report.leftoversRemaining).toEqual([]);
		expect(account.live.size).toBe(0);
	});

	it('sweeps the security groups and deletes the stack again when its first delete ends in DELETE_FAILED', async () => {
		const account = new FakeAccount();
		account.holdsNetwork = true;
		account.interfacesHeld = 1;
		const run = options();
		const report = await tearDownStack(account, 'proxyloom-demo', run);
		expect(account.calls.filter((call) => call.startsWith('delete-stack'))).toHaveLength(2);
		expect(report.stackDeleted).toBe(true);
		expect(report.leftoversRemaining).toEqual([]);
		// The pause between the attempts is the drain time of the interfaces.
		expect(run.elapsed()).toBeGreaterThanOrEqual(60_000);
	});

	it('deletes the network interfaces Lambda left available, then deletes the stack again', async () => {
		const account = new FakeAccount();
		account.detached = ['eni-05f17bc023bba169e'];
		const run = options();
		const report = await tearDownStack(account, 'proxyloom-demo', run);
		expect(account.calls).toContain('list-detached proxyloom-demo');
		expect(account.calls).toContain('delete-eni eni-05f17bc023bba169e');
		expect(account.calls.filter((call) => call.startsWith('delete-stack'))).toHaveLength(2);
		expect(report.stackDeleted).toBe(true);
		expect(run.lines).toContain('proxyloom-demo: deleted the detached Lambda network interface eni-05f17bc023bba169e');
	});

	it('retries a stack that an earlier run left in DELETE_FAILED, sweeping first', async () => {
		const account = new FakeAccount();
		account.stack = { ...account.stack!, status: 'DELETE_FAILED' };
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report.stackDeleted).toBe(true);
		expect(account.calls.filter((call) => call.startsWith('delete-stack'))).toHaveLength(1);
		expect(account.calls.findIndex((call) => call.startsWith('security-group'))).toBeLessThan(
			account.calls.findIndex((call) => call.startsWith('delete-stack')),
		);
	});

	it('gives up with a named error after three failed deletes', async () => {
		const account = new FakeAccount();
		account.holdsNetwork = true;
		account.interfacesHeld = 99;
		account.refuse = new Set(SGS);
		await expect(tearDownStack(account, 'proxyloom-demo', options())).rejects.toThrow(/DELETE_FAILED\) 3 times/);
	});

	it('sweeps what is tagged for the stage when the stack is already gone', async () => {
		const account = new FakeAccount();
		account.stack = undefined;
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report.leftoversDeleted.map((action) => action.kind).toSorted()).toEqual([
			...Array(4).fill('log-group'),
			'security-group',
			'security-group',
		]);
		expect(account.live.size).toBe(0);
	});

	it("never sweeps another stage, another project, or the stack's own security groups", async () => {
		const account = new FakeAccount();
		account.holdsNetwork = true;
		const foreign = arn('ec2', 'security-group/sg-0ccc3333');
		const teleward = arn('ec2', 'security-group/sg-0ddd4444');
		const other = arn('ec2', 'security-group/sg-0eee5555');
		for (const value of [foreign, teleward, other]) account.live.add(value);
		account.tagged = [
			...tagFor(SGS),
			{ arn: foreign, tags: { project: 'proxyloom', stage: 'other' } },
			{ arn: teleward, tags: { project: 'teleward', stage: 'demo' } },
			{ arn: other, tags: {} },
		];
		account.ownIds = new Set(['sg-0bbb2222']);
		await tearDownStack(account, 'proxyloom-demo', options());
		expect(account.live.has(foreign)).toBe(true);
		expect(account.live.has(teleward)).toBe(true);
		expect(account.live.has(other)).toBe(true);
		// The stack's own group is CloudFormation's to delete, never the sweep's.
		expect(account.calls.filter((call) => call.startsWith('security-group'))).toEqual(['security-group sg-0aaa1111']);
	});

	it('does not sweep a registry stack or an unnamed stage by tag', async () => {
		const account = new FakeAccount();
		account.stack = undefined;
		const report = await tearDownStack(account, 'proxyloom-demo-registry', options());
		expect(report.leftoversDeleted.filter((action) => action.kind === 'security-group')).toEqual([]);
		expect(account.live.has(SGS[0]!)).toBe(true);
	});

	it('goes on with the other leftovers when one delete is refused, and reports the refused one', async () => {
		const account = new FakeAccount();
		account.stack = undefined;
		account.refuse = new Set([SGS[0]!]);
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report.leftoversRemaining.map((action) => action.arn)).toEqual([SGS[0]]);
		expect(report.leftoversDeleted.length).toBe(5);
		expect(outcomeOf([report])).toMatchObject({ failed: true });
		expect(outcomeOf([report]).warnings[0]).toContain(SGS[0]);
	});

	it('a dry run lists what it would delete, deletes nothing and does not fail', async () => {
		const account = new FakeAccount();
		const report = await tearDownStack(account, 'proxyloom-demo', options({ dryRun: true }));
		expect(report.leftoversDeleted).toEqual([]);
		expect(report.leftoversPlanned.length).toBeGreaterThan(0);
		expect(outcomeOf([report]).failed).toBe(false);
	});

	it('is idempotent: a second run finds nothing and takes no second snapshot', async () => {
		const account = new FakeAccount();
		await tearDownStack(account, 'proxyloom-demo', options());
		const calls = account.calls.length;
		const again = await tearDownStack(account, 'proxyloom-demo', options());
		expect(again.stackDeleted).toBe(true);
		expect(again.leftoversDeleted).toEqual([]);
		expect(account.calls).toHaveLength(calls);
		expect(account.snapshots.size).toBe(1);
	});

	it('reuses the snapshot a concurrent run already made', async () => {
		const account = new FakeAccount();
		const id = snapshotIdentifier({ name: 'proxyloom-demo', tags: TAGS }, new Date());
		account.snapshots.set(id, { status: 'available', polls: 0 });
		await tearDownStack(account, 'proxyloom-demo', options());
		expect(account.calls.filter((call) => call.startsWith('snapshot'))).toEqual([]);
	});

	it('treats a snapshot another run creates between the check and the call as ours', async () => {
		const account = new FakeAccount();
		const original = account.createSnapshot.bind(account);
		account.createSnapshot = async (db, id) => {
			account.snapshots.set(id, { status: 'available', polls: 0 });
			return original(db, id);
		};
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report.stackDeleted).toBe(true);
	});

	it('waits while the database is busy and keeps the stack if the snapshot fails', async () => {
		const account = new FakeAccount();
		let attempts = 0;
		account.createSnapshot = async () => {
			if (++attempts < 3) throw new AwsError('InvalidDBInstanceStateFault');
			account.snapshots.set('x', { status: 'failed', polls: 0 });
		};
		account.describeSnapshot = async (id) => (id === 'x' || attempts < 3 ? undefined : { status: 'failed' });
		await expect(tearDownStack(account, 'proxyloom-demo', options())).rejects.toThrow(/failed; the database is kept/);
		expect(account.stack?.status).toBe('CREATE_COMPLETE');
		expect(account.calls).not.toContain('delete-stack proxyloom-demo');
	});

	it('does not delete the stack when the snapshot never becomes available before the deadline', async () => {
		const account = new FakeAccount();
		account.describeSnapshot = async () => ({ status: 'creating' });
		await expect(tearDownStack(account, 'proxyloom-demo', options({ deadlineMs: 60_000 }))).rejects.toThrow(
			/Timed out waiting for snapshot/,
		);
		expect(account.calls.some((call) => call.startsWith('delete-stack'))).toBe(false);
	});

	it('fails loudly when the stack delete fails, and says where to look', async () => {
		const account = new FakeAccount();
		account.describeStack = async () => ({
			...account.stack!,
			status: account.calls.some((c) => c.startsWith('delete-stack')) ? 'DELETE_FAILED' : 'CREATE_COMPLETE',
		});
		await expect(tearDownStack(account, 'proxyloom-demo', options())).rejects.toThrow(/DELETE_FAILED/);
	});

	it('waits for a stack that is still being created', async () => {
		const account = new FakeAccount();
		account.stack = { ...account.stack!, status: 'CREATE_IN_PROGRESS' };
		let polls = 0;
		const original = account.describeStack.bind(account);
		account.describeStack = async (name) => {
			if (++polls === 3 && account.stack?.status === 'CREATE_IN_PROGRESS')
				account.stack = { ...account.stack, status: 'CREATE_COMPLETE' };
			return original(name);
		};
		const run = options();
		await tearDownStack(account, 'proxyloom-demo', run);
		expect(run.elapsed()).toBeGreaterThan(0);
		expect(account.stack).toBeUndefined();
	});

	it('reports a missing stack as already deleted', async () => {
		const account = new FakeAccount();
		account.stack = undefined;
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report).toMatchObject({ stackDeleted: true, snapshot: undefined });
	});

	it('gives up on a stuck security group at the deadline and reports it as remaining', async () => {
		const account = new FakeAccount();
		account.deleteStack = async function (this: FakeAccount, name: string) {
			this.stack = { ...this.stack!, status: 'DELETE_IN_PROGRESS' };
			this.calls.push(`delete-stack ${name}`);
		};
		account.deleteLeftover = async (action) => {
			if (action.kind === 'security-group') throw new AwsError('DependencyViolation');
			account.live.delete(action.arn);
		};
		const report = await tearDownStack(account, 'proxyloom-demo', options({ deadlineMs: 120_000 }));
		expect(report.leftoversRemaining.map((action) => action.kind)).toContain('security-group');
	});

	it('does not retry an error it does not know forever: the resource is reported as remaining', async () => {
		const account = new FakeAccount();
		account.deleteStack = async function (this: FakeAccount) {
			this.stack = { ...this.stack!, status: 'DELETE_IN_PROGRESS' };
		};
		account.deleteLeftover = async () => {
			throw new AwsError('AccessDenied');
		};
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report.leftoversRemaining.length).toBeGreaterThan(0);
		expect(outcomeOf([report]).failed).toBe(true);
	});

	describe('dry run', () => {
		it('reads and reports, and changes nothing', async () => {
			const account = new FakeAccount();
			const run = options({ dryRun: true });
			const report = await tearDownStack(account, 'proxyloom-demo', run);
			expect(account.calls).toEqual([]);
			expect(account.stack?.status).toBe('CREATE_COMPLETE');
			expect(report.snapshot).toBe('proxyloom-demo-20261204T130000Z');
			expect(run.lines.join('\n')).toMatch(/would snapshot proxyloom-demo-db as proxyloom-demo-20261204T130000Z/);
			expect(report.leftoversPlanned.length).toBeGreaterThan(0);
			expect(report.leftoversRemaining).toEqual([]);
		});
	});
});

/** The stack looks expired at the first read and changes at the `after`-th read, the way a deploy would change it. */
const changingAfter = (account: FakeAccount, after: number, change: Partial<StackSummary>) => {
	const original = account.describeStack.bind(account);
	let reads = 0;
	account.describeStack = async (name) => {
		const stack = await original(name);
		return stack && ++reads > after ? { ...stack, ...change } : stack;
	};
};

describe('the deploy lock holds for the whole run (an expiry run re-reads the stack before each destructive step)', () => {
	const NOW = Date.parse('2026-12-04T14:00:00Z');
	const dueOptions = () => {
		let elapsed = 0;
		return options({
			requireDue: true,
			clock: { now: () => NOW + elapsed, sleep: async (ms) => void (elapsed += ms) },
		});
	};
	it('does nothing when a deploy has started on the stack since the list was read', async () => {
		const account = new FakeAccount();
		changingAfter(account, 1, { status: 'UPDATE_IN_PROGRESS' });
		const report = await tearDownStack(account, 'proxyloom-demo', dueOptions());
		expect(account.calls).toEqual([]);
		expect(report.stackDeleted).toBe(false);
	});

	it('stops before the delete when the snapshot took long enough for a deploy to move the expiry', async () => {
		const account = new FakeAccount();
		// Reads: 1 the first description, 2 the check before the snapshot; 3 and on come after it.
		changingAfter(account, 2, { tags: { ...TAGS, 'expires-at': '2026-12-04T18:00:00Z' } });
		const report = await tearDownStack(account, 'proxyloom-demo', dueOptions());
		expect(account.calls.some((call) => call.startsWith('snapshot'))).toBe(true);
		expect(account.calls.some((call) => call.startsWith('delete-stack'))).toBe(false);
		expect(report.stackDeleted).toBe(false);
	});

	it('still finishes a delete that is already in progress', async () => {
		const account = new FakeAccount();
		account.stack = { ...account.stack!, status: 'DELETE_IN_PROGRESS' };
		const report = await tearDownStack(account, 'proxyloom-demo', dueOptions());
		expect(report.stackDeleted).toBe(true);
	});

	it('an explicit request deletes a stack that is not due', async () => {
		const account = new FakeAccount();
		changingAfter(account, 0, { tags: { ...TAGS, 'expires-at': '2099-01-01T00:00:00Z' } });
		const report = await tearDownStack(account, 'proxyloom-demo', options());
		expect(report.stackDeleted).toBe(true);
	});
});

describe('a pass ends before its session does', () => {
	it('pauses, not fails, when the budget is used up while waiting, and a second pass finishes the job', async () => {
		const account = new FakeAccount();
		account.deleteLag = 40;
		const first = options();
		await expect(tearDownStack(account, 'proxyloom-demo', { ...first, budgetEndsAt: 5 * 60_000 })).rejects.toSatisfy(
			isPause,
		);
		expect(account.stack?.status).toBe('DELETE_IN_PROGRESS');
		const second = options();
		const report = await tearDownStack(account, 'proxyloom-demo', { ...second, deadlineMs: 20 * 60_000 });
		expect(report.stackDeleted).toBe(true);
		expect(account.live.size).toBe(0);
	});

	it.each(['ExpiredToken', 'ExpiredTokenException', 'RequestExpired'])(
		'treats %s from a sweep as a pause, not as a refused delete',
		async (name) => {
			const account = new FakeAccount();
			const original = account.deleteLeftover.bind(account);
			account.deleteLeftover = async () => {
				account.deleteLeftover = original;
				throw new AwsError(name);
			};
			await expect(tearDownStack(account, 'proxyloom-demo', options())).rejects.toSatisfy(isPause);
		},
	);

	it('is not a pause when AccessDenied refuses a delete', () =>
		expect(isPause(new AwsError('AccessDenied'))).toBe(false));
});

describe('the lock is read again before the final sweep', () => {
	it('leaves a recreated stack and its resources alone', async () => {
		const account = new FakeAccount();
		let time = Date.parse('2026-12-04T14:00:00Z');
		const run = {
			...options(),
			requireDue: true,
			clock: { now: () => time, sleep: async (ms: number) => void (time += ms) },
		};
		const original = account.describeStack.bind(account);
		let seenGone = false;
		account.describeStack = async (name) => {
			const stack = await original(name);
			if (stack) return stack;
			// The first read that finds the stack gone ends the delete wait; then a deploy brings the stack back.
			if (!seenGone) {
				seenGone = true;
				return undefined;
			}
			return {
				name,
				status: 'CREATE_IN_PROGRESS',
				tags: TAGS,
				outputs: {},
				createdAt: new Date('2026-12-04T14:00:00Z'),
			};
		};
		const report = await tearDownStack(account, 'proxyloom-demo', run);
		expect(report.leftoversDeleted).toEqual([]);
		expect(report.stackDeleted).toBe(true);
	});
});
