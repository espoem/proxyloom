// The decisions of the teardown, free of any AWS client so they can be tested against recorded responses
// (docs/adr/0009). aws-teardown.ts reads AWS, calls these, and acts on what they return.
import * as z from 'zod/mini';

/** The stack names the teardown may touch. Anything else, such as another project's stack, is refused. */
/** `proxyloom-toolkit` is the CDK bootstrap stack: it fits the pattern of a stage and is never a deployment. */
export const STACK_NAME = /^proxyloom-(?!toolkit(?:-registry)?$)[a-z][a-z0-9]{0,11}(?:-registry)?$/;
const EXPIRES_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The backstop on a deployment's age: a stack older than this is torn down whatever its `expires-at` says. The longest
 * ttl is four hours counted from the end of a deploy that takes up to two, so eight hours is never a live deployment.
 */
export const HARD_MAX_AGE_HOURS = 8;

export interface StackSummary {
	name: string;
	status: string;
	tags: Readonly<Record<string, string>>;
	outputs: Readonly<Record<string, string>>;
	/** When the stack was first created; the backstop counts from it. Unset in a test that does not need it. */
	createdAt?: Date;
}

const Instant = z.pipe(
	z.string().check(z.regex(EXPIRES_AT)),
	z.transform((value) => new Date(value)),
);

/** The instant the `expires-at` tag names, or undefined when the tag is missing or not in the one accepted format. */
export function expiresAtOf(stack: Pick<StackSummary, 'tags'>): Date | undefined {
	const parsed = z.safeParse(Instant, stack.tags['expires-at']);
	return parsed.success && !Number.isNaN(parsed.data.getTime()) ? parsed.data : undefined;
}

const ALREADY_GONE = /^DELETE_(COMPLETE|IN_PROGRESS)$/;
/** A deploy (or its rollback) is still working on the stack: its owner is the deploy workflow, not the teardown. */
const BEING_DEPLOYED = /^(CREATE|UPDATE|ROLLBACK|IMPORT|REVIEW).*_IN_PROGRESS$|^UPDATE_COMPLETE_CLEANUP_IN_PROGRESS$/;

/**
 * The stacks whose time is up: tagged `project=proxyloom`, with a valid `expires-at` not after `now`, or older than
 * HARD_MAX_AGE_HOURS. A stack with no or a malformed tag is never expired by the tag (it is somebody's, or a mistake to
 * look at, not to delete), and a stack tagged for another project is never selected at all. Three rules keep the run
 * from hurting a deployment:
 *
 * - a stack being created or updated is skipped (the deploy owns it; the next run looks again);
 * - a stack already being deleted is left to finish, which makes a second run harmless;
 * - a stack stuck in DELETE_FAILED is retried on every run, expired or not: its earlier attempt only started because it
 *   had expired.
 */
export function expiredStacks(stacks: readonly StackSummary[], now: Date): StackSummary[] {
	return stacks.filter((stack) => {
		if (!STACK_NAME.test(stack.name) || stack.tags['project'] !== 'proxyloom' || ALREADY_GONE.test(stack.status))
			return false;
		if (stack.status === 'DELETE_FAILED') return true;
		const tooOld =
			stack.createdAt !== undefined && stack.createdAt.getTime() + HARD_MAX_AGE_HOURS * 3_600_000 <= now.getTime();
		if (BEING_DEPLOYED.test(stack.status) && !tooOld) return false;
		const expiresAt = expiresAtOf(stack);
		return tooOld || (expiresAt !== undefined && expiresAt.getTime() <= now.getTime());
	});
}

/**
 * Whether a stack the run already chose is still due when the run is about to act on it. A teardown can take an hour,
 * and a deploy can start (or move `expires-at`) after the list was read, so every destructive step asks again with
 * a fresh description. A delete already in progress stays due: finishing it is the idempotent path.
 */
export function stillDue(fresh: StackSummary, now: Date): boolean {
	return fresh.status === 'DELETE_IN_PROGRESS' || expiredStacks([fresh], now).length === 1;
}

/** Application stacks first, then the registry stack they pull from, each group in name order. */
export function deletionOrder(stacks: readonly StackSummary[]): StackSummary[] {
	const registry = (stack: StackSummary) => stack.name.endsWith('-registry');
	return stacks.toSorted((a, b) => Number(registry(a)) - Number(registry(b)) || a.name.localeCompare(b.name));
}

/** `proxyloom-demo-20261204T130000Z`: unique per deployment, so a rerun of one teardown finds its own snapshot. */
export function snapshotIdentifier(stack: Pick<StackSummary, 'name' | 'tags'>, createdAt: Date): string {
	const stamp = (expiresAtOf(stack) ?? createdAt)
		.toISOString()
		.replace(/\.\d{3}Z$/, 'Z')
		.replace(/[-:]/g, '');
	return `${stack.name}-${stamp}`;
}

/** What a stack delete can leave behind for one stack, found by tag and by name prefix (never by the stack's outputs). */
export interface ManagedArns {
	securityGroups: string[];
	logGroups: string[];
}

export type LeftoverKind = 'security-group' | 'log-group';

export interface LeftoverAction {
	kind: LeftoverKind;
	arn: string;
}

export interface LeftoverPlan {
	actions: LeftoverAction[];
}

/**
 * What to delete after (or while) the stack is gone. `existing` is the subset of the recorded ARNs that still exists.
 * Security groups come first: a VPC function's network interfaces hold them for a while after the function is deleted,
 * and the stack's own delete is what waits on them, so a sweep that finds one still in use retries on the next pass.
 */
export function planLeftovers(recorded: ManagedArns, existing: ReadonlySet<string>): LeftoverPlan {
	const still = (arns: readonly string[]) => arns.filter((arn) => existing.has(arn));
	return {
		actions: [
			...still(recorded.securityGroups).map((arn): LeftoverAction => ({ kind: 'security-group', arn })),
			...still(recorded.logGroups).map((arn): LeftoverAction => ({ kind: 'log-group', arn })),
		],
	};
}

/** Whether a failed AWS call is a finished one (the resource is gone), a busy one to retry until the deadline, or a failure. */
export function classifyAwsError(errorName: string): 'done' | 'retry' | 'fail' {
	if (/NotFound|DoesNotExist|ResourceNotFoundException/.test(errorName)) return 'done';
	if (
		/InUse|DependencyViolation|OperationNotPermitted|InvalidDBInstanceState|Throttl|RequestLimitExceeded|ConcurrentOperation/.test(
			errorName,
		)
	)
		return 'retry';
	return 'fail';
}

/** A resource the Resource Groups Tagging API returned: the ARN and its tags. */
export interface TaggedResource {
	arn: string;
	tags: Readonly<Record<string, string>>;
}

/** `proxyloom-demo` gives `demo`; the registry stack and any other name give undefined. */
export const stageOf = (stackName: string): string | undefined =>
	/^proxyloom-([a-z][a-z0-9]{0,11})$/.exec(stackName)?.[1];

/** The resource types the sweep deletes by tag. */
const SECURITY_GROUP = /^arn:aws:ec2:eu-north-1:\d{12}:security-group\/sg-[0-9a-f]+$/;

/** The union of two sets of ARNs, without duplicates. */
export function mergeManaged(a: ManagedArns, b: ManagedArns): ManagedArns {
	return {
		securityGroups: [...new Set([...a.securityGroups, ...b.securityGroups])],
		logGroups: [...new Set([...a.logGroups, ...b.logGroups])],
	};
}

/**
 * What a stack left behind for one stage, found by its tags (the stack's outputs are gone once the stack is, and are
 * never written if a deploy failed before it finished). A resource counts only with `project=proxyloom` and
 * `stage=<stage>`, so a live deployment of another stage and any other project's resource are never named. `ownIds`
 * are the physical ids of the stack's own resources (CloudFormation deletes those): they are left out.
 */
export function managedFromTagged(
	resources: readonly TaggedResource[],
	stage: string,
	ownIds: ReadonlySet<string>,
): ManagedArns {
	const found: ManagedArns = { securityGroups: [], logGroups: [] };
	for (const resource of resources) {
		if (resource.tags['project'] !== 'proxyloom' || resource.tags['stage'] !== stage) continue;
		if (ownIds.has(resource.arn) || ownIds.has(resource.arn.split('/').pop() ?? '')) continue;
		if (SECURITY_GROUP.test(resource.arn)) found.securityGroups.push(resource.arn);
	}
	return mergeManaged({ securityGroups: [], logGroups: [] }, found);
}

/**
 * The stages that still have tagged resources although no stack of that stage exists any more: the leftovers of a
 * teardown that was interrupted, or of a deploy that failed before it finished. Each is a stack name to sweep. A stage
 * with a stack in any state is left to that stack's own teardown.
 */
export function orphanStages(resources: readonly TaggedResource[], stackNames: readonly string[]): string[] {
	const stages = new Set<string>();
	for (const resource of resources) {
		const stage = resource.tags['stage'];
		if (resource.tags['project'] === 'proxyloom' && stage !== undefined && SECURITY_GROUP.test(resource.arn))
			stages.add(stage);
	}
	return [...stages]
		.map((stage) => `proxyloom-${stage}`)
		.filter((name) => STACK_NAME.test(name) && !stackNames.includes(name))
		.toSorted();
}
