import { describe, expect, it } from 'vitest';
import {
	classifyAwsError,
	deletionOrder,
	expiredStacks,
	expiresAtOf,
	managedFromTagged,
	orphanStages,
	HARD_MAX_AGE_HOURS,
	planLeftovers,
	snapshotIdentifier,
	stillDue,
	type ManagedArns,
	type StackSummary,
} from './aws-teardown-core.ts';
import { STACK_NAME } from './proxyloom-names.ts';

const NOW = new Date('2026-12-04T13:00:00Z');
const stack = (name: string, tags: Record<string, string>, status = 'CREATE_COMPLETE'): StackSummary => ({
	name,
	status,
	tags,
	outputs: {},
});
const created = (name: string, tags: Record<string, string>, status: string, createdAt: string): StackSummary => ({
	...stack(name, tags, status),
	createdAt: new Date(createdAt),
});
const mine = (expires: string) => ({ project: 'proxyloom', 'expires-at': expires });

describe('expiredStacks', () => {
	it('selects stacks whose expires-at is not after now, including exactly now', () => {
		const result = expiredStacks(
			[
				stack('proxyloom-old', mine('2026-12-04T12:59:59Z')),
				stack('proxyloom-now', mine('2026-12-04T13:00:00Z')),
				stack('proxyloom-later', mine('2026-12-04T13:00:01Z')),
			],
			NOW,
		);
		expect(result.map((s) => s.name)).toEqual(['proxyloom-old', 'proxyloom-now']);
	});

	it.each([
		['no tag', {}],
		['an empty tag', mine('')],
		['a date without a time', mine('2026-12-03')],
		['an offset instead of Z', mine('2026-12-03T10:00:00+01:00')],
		['milliseconds', mine('2026-12-03T10:00:00.000Z')],
		['text', mine('tomorrow')],
		['an impossible date', mine('2026-13-45T99:99:99Z')],
	])('never expires a stack with %s', (_n, tags) => {
		expect(expiredStacks([stack('proxyloom-x', tags)], NOW)).toEqual([]);
	});

	it('ignores stacks of another project or with a name outside the proxyloom pattern', () => {
		expect(expiredStacks([stack('proxyloom-x', { ...mine('2020-01-01T00:00:00Z'), project: 'other' })], NOW)).toEqual(
			[],
		);
		for (const name of [
			'other-x',
			'proxyloom',
			'Proxyloom-x',
			'proxyloom-x;rm',
			'proxyloom-' + 'a'.repeat(13),
			'proxyloom-x-registry-y',
		]) {
			expect(expiredStacks([stack(name, mine('2020-01-01T00:00:00Z'))], NOW)).toEqual([]);
		}
	});

	it('leaves stacks that are already deleting or deleted', () => {
		expect(expiredStacks([stack('proxyloom-x', mine('2020-01-01T00:00:00Z'), 'DELETE_IN_PROGRESS')], NOW)).toEqual([]);
		expect(expiredStacks([stack('proxyloom-x', mine('2020-01-01T00:00:00Z'), 'DELETE_COMPLETE')], NOW)).toEqual([]);
		expect(expiredStacks([stack('proxyloom-x', mine('2020-01-01T00:00:00Z'), 'DELETE_FAILED')], NOW)).toHaveLength(1);
	});
});

describe('expiresAtOf', () => {
	it('parses the one accepted format', () =>
		expect(expiresAtOf({ tags: mine('2026-12-04T13:00:00Z') })?.toISOString()).toBe('2026-12-04T13:00:00.000Z'));
});

describe('deletionOrder and snapshotIdentifier', () => {
	it('puts the registry stack after the application stack', () => {
		const names = deletionOrder([
			stack('proxyloom-demo-registry', {}),
			stack('proxyloom-b', {}),
			stack('proxyloom-demo', {}),
		]).map((s) => s.name);
		expect(names).toEqual(['proxyloom-b', 'proxyloom-demo', 'proxyloom-demo-registry']);
	});

	it('names the snapshot after the stack and its expiry, so one deployment has one snapshot', () => {
		expect(
			snapshotIdentifier(
				{ name: 'proxyloom-demo', tags: mine('2026-12-04T13:00:00Z') },
				new Date('2026-01-01T00:00:00Z'),
			),
		).toBe('proxyloom-demo-20261204T130000Z');
		expect(snapshotIdentifier({ name: 'proxyloom-demo', tags: {} }, new Date('2026-01-01T00:00:00.123Z'))).toBe(
			'proxyloom-demo-20260101T000000Z',
		);
	});

	it('produces an identifier RDS accepts (letters, digits, hyphens, at most 255, no double hyphen)', () => {
		const id = snapshotIdentifier({ name: 'proxyloom-demo', tags: mine('2026-12-04T13:00:00Z') }, NOW);
		expect(id).toMatch(/^[A-Za-z][A-Za-z0-9-]{0,254}$/);
		expect(id).not.toMatch(/--/);
	});
});

describe('planLeftovers', () => {
	const sg = 'arn:aws:ec2:eu-north-1:111111111111:security-group/sg-0aaa1111';
	const group = 'arn:aws:logs:eu-north-1:111111111111:log-group:/proxyloom/proxyloom-demo/normalizer:*';
	const recorded: ManagedArns = { securityGroups: [sg], logGroups: [group] };

	it('deletes the security groups before the log groups', () => {
		expect(planLeftovers(recorded, new Set([sg, group])).actions).toEqual([
			{ kind: 'security-group', arn: sg },
			{ kind: 'log-group', arn: group },
		]);
	});

	it('plans nothing for what is already gone', () => {
		expect(planLeftovers(recorded, new Set()).actions).toEqual([]);
	});

	it('plans only what still exists', () => {
		expect(planLeftovers(recorded, new Set([group])).actions).toEqual([{ kind: 'log-group', arn: group }]);
	});
});

describe('classifyAwsError', () => {
	it.each([
		['LoadBalancerNotFoundException', 'done'],
		['DBSnapshotNotFound', 'done'],
		['ResourceInUseException', 'retry'],
		['DependencyViolation', 'retry'],
		['ThrottlingException', 'retry'],
		['AccessDenied', 'fail'],
		['ValidationError', 'fail'],
	])('%s is %s', (name, verdict) => expect(classifyAwsError(name)).toBe(verdict));
});

// Review F7: the teardown must never delete a stack a deploy is still working on, and must always end a stuck one.
describe('expiredStacks and the deploy', () => {
	const expired = mine('2026-12-04T12:00:00Z');

	it.each(['CREATE_IN_PROGRESS', 'UPDATE_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS'])(
		'leaves an expired stack in %s to the deploy',
		(status) => expect(expiredStacks([stack('proxyloom-demo', expired, status)], NOW)).toEqual([]),
	);

	it('takes a stack in a settled state, including a failed create or update', () => {
		const names = [
			'CREATE_COMPLETE',
			'UPDATE_COMPLETE',
			'CREATE_FAILED',
			'ROLLBACK_COMPLETE',
			'UPDATE_ROLLBACK_COMPLETE',
		];
		for (const status of names) expect(expiredStacks([stack('proxyloom-demo', expired, status)], NOW)).toHaveLength(1);
	});

	it('retries DELETE_FAILED on every run, even before the expiry', () => {
		const result = expiredStacks([stack('proxyloom-demo', mine('2099-01-01T00:00:00Z'), 'DELETE_FAILED')], NOW);
		expect(result).toHaveLength(1);
	});

	it('ignores DELETE_FAILED of a stack that is not tagged project=proxyloom', () => {
		expect(expiredStacks([stack('proxyloom-demo', { project: 'teleward' }, 'DELETE_FAILED')], NOW)).toEqual([]);
		expect(expiredStacks([stack('proxyloom-demo', {}, 'DELETE_FAILED')], NOW)).toEqual([]);
	});

	it(`takes a stack older than ${HARD_MAX_AGE_HOURS} hours whatever its tag says, but not a younger one`, () => {
		const old = created('proxyloom-demo', mine('2099-01-01T00:00:00Z'), 'UPDATE_COMPLETE', '2026-12-04T04:59:59Z');
		const young = created('proxyloom-demo', mine('2099-01-01T00:00:00Z'), 'UPDATE_COMPLETE', '2026-12-04T05:00:01Z');
		expect(expiredStacks([old], NOW)).toHaveLength(1);
		expect(expiredStacks([young], NOW)).toEqual([]);
		expect(expiredStacks([created('proxyloom-demo', {}, 'UPDATE_COMPLETE', '2026-12-04T00:00:00Z')], NOW)).toEqual([]);
	});

	it('takes an in-progress stack only once it is past the age backstop (stuck)', () => {
		const stuck = created('proxyloom-demo', expired, 'CREATE_IN_PROGRESS', '2026-12-03T12:00:00Z');
		expect(expiredStacks([stuck], NOW)).toHaveLength(1);
	});
});

describe('resources found by tag', () => {
	const sg = 'arn:aws:ec2:eu-north-1:111111111111:security-group/sg-0aaa1111';
	const bucket = 'arn:aws:s3:::proxyloom-demo-raw';
	const ours = { project: 'proxyloom', stage: 'demo' };

	it('names the security groups of one stage and nothing else', () => {
		const found = managedFromTagged(
			[
				{ arn: sg, tags: ours },
				{ arn: bucket, tags: ours },
			],
			'demo',
			new Set(),
		);
		expect(found).toEqual({ securityGroups: [sg], logGroups: [] });
	});

	it.each([
		['another stage', { project: 'proxyloom', stage: 'other' }],
		['another project (teleward)', { project: 'teleward', stage: 'demo' }],
		['no stage tag', { project: 'proxyloom' }],
		['no tags', {}],
	])('names nothing tagged for %s', (_name, tags) =>
		expect(Object.values(managedFromTagged([{ arn: sg, tags }], 'demo', new Set())).flat()).toEqual([]),
	);

	it('leaves out what the stack owns, by id or by ARN', () => {
		expect(
			Object.values(managedFromTagged([{ arn: sg, tags: ours }], 'demo', new Set(['sg-0aaa1111']))).flat(),
		).toEqual([]);
		expect(Object.values(managedFromTagged([{ arn: sg, tags: ours }], 'demo', new Set([sg]))).flat()).toEqual([]);
	});

	it.each([
		'arn:aws:ec2:us-east-1:111111111111:security-group/sg-0aaa1111',
		'arn:aws:ec2:eu-north-1:111111111111:security-group/sg-0aaa1111/../x',
		'arn:aws:ec2:eu-north-1:111111111111:security-group/sg-0aaa1111\n',
		'arn:aws:iam::111111111111:role/proxyloom-github-deploy',
		'arn:aws:ec2:eu-north-1:111111111111:instance/i-0abc',
	])('ignores the ARN %j', (candidate) =>
		expect(Object.values(managedFromTagged([{ arn: candidate, tags: ours }], 'demo', new Set())).flat()).toEqual([]),
	);

	it('finds the stages that still have tagged resources and no stack', () => {
		const resources = [
			{ arn: sg, tags: ours },
			{ arn: sg, tags: { project: 'proxyloom', stage: 'gone' } },
			{ arn: sg, tags: { project: 'proxyloom', stage: 'Bad_Stage' } },
			{ arn: sg, tags: { project: 'teleward', stage: 'theirs' } },
			{ arn: 'arn:aws:iam::111111111111:role/x', tags: { project: 'proxyloom', stage: 'role' } },
		];
		expect(orphanStages(resources, ['proxyloom-demo'])).toEqual(['proxyloom-gone']);
		expect(orphanStages(resources, [])).toEqual(['proxyloom-demo', 'proxyloom-gone']);
	});
});

describe('how long a sweep takes on hostile input', () => {
	it('classifies and filters 50k repeated characters in well under 200 ms', () => {
		const hostile = 'a'.repeat(50_000);
		const start = performance.now();
		classifyAwsError(hostile);
		managedFromTagged(
			[
				{
					arn: `arn:aws:ec2:eu-north-1:111111111111:security-group/sg-${hostile}`,
					tags: { project: 'proxyloom', stage: 'demo' },
				},
			],
			'demo',
			new Set(),
		);
		expect(performance.now() - start).toBeLessThan(200);
	});
});

describe('STACK_NAME', () => {
	it.each(['proxyloom-demo', 'proxyloom-demo-registry', 'proxyloom-a1'])('accepts %s', (name) =>
		expect(STACK_NAME.test(name)).toBe(true),
	);

	it.each([
		'proxyloom-toolkit',
		'proxyloom-toolkit-registry',
		'teleward-demo',
		'proxyloom-',
		'proxyloom-Demo',
		'proxyloom-demo\n',
		'proxyloom-demo-registry-registry',
	])('refuses %j (the CDK bootstrap stack, another project, a malformed name)', (name) =>
		expect(STACK_NAME.test(name)).toBe(false),
	);
});

describe('stillDue', () => {
	const due = stack('proxyloom-demo', mine('2026-12-04T12:00:00Z'));

	it('is true for an expired stack and for a delete that is already running', () => {
		expect(stillDue(due, NOW)).toBe(true);
		expect(stillDue({ ...due, status: 'DELETE_IN_PROGRESS' }, NOW)).toBe(true);
	});

	it.each([
		['a deploy started on it', { ...due, status: 'UPDATE_IN_PROGRESS' }],
		['a deploy moved the expiry', { ...due, tags: mine('2026-12-04T18:00:00Z') }],
		['the tag is gone', { ...due, tags: { project: 'proxyloom' } }],
		['it is another project', { ...due, tags: { project: 'teleward', 'expires-at': '2026-12-04T12:00:00Z' } }],
	])('is false when %s', (_name, fresh) => expect(stillDue(fresh, NOW)).toBe(false));
});
