import { App, DefaultStackSynthesizer, Tags } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as z from 'zod/mini';
import { REGION, STAGE } from '../../../scripts/proxyloom-names.ts';
import { ProxyloomStack } from './proxyloom-stack.ts';
import { RegistryStack } from './registry-stack.ts';
import { EXPIRES_AT_TAG, expiresAt } from './ttl.ts';

/**
 * The CDK bootstrap of this project: its own qualifier and toolkit stack, so teleward's bootstrap (and the account's
 * default) shares no role or bucket with this deployment. The same values are in `cdk.json` and in the IAM documents of
 * `scripts/aws-oidc-policy.ts`; a test compares the three.
 */
export const CDK_QUALIFIER = 'pxloom';
export const TOOLKIT_STACK_NAME = 'proxyloom-toolkit';
/** The managed policy the bootstrap creates and every IAM role of the stacks carries (`scripts/aws-oidc-policy.ts`). */
export const BOUNDARY_POLICY_NAME = 'proxyloom-boundary';

const Context = z.object({
	stage: z.prefault(z.string().check(z.regex(STAGE)), 'demo'),
	ttlHours: z.prefault(z.string(), '1'),
	/** Hours added to the expiry while a deploy runs; the last pass passes 0 so the ttl counts from completion. */
	graceHours: z.prefault(z.string(), '0'),
	/** The commit the images were pushed under; without it only the registry stack exists. */
	imageTag: z.optional(z.string().check(z.regex(/^[0-9a-f]{40}$/))),
	/** A teleward bus to forward `provider.upserted` to. Only its buses are accepted: the boundary allows nothing else. */
	/**
	 * Memory of the accuracy evaluator in MB. 1024 is the measured floor for a real-sized NRPZS file (ADR 7). An account
	 * whose Lambda memory is capped (a new one allows 512 until AWS raises it) passes 512: the demo crawl fits, a full
	 * official file does not.
	 */
	evaluatorMemoryMb: z.prefault(z.string().check(z.regex(/^(512|1024|2048)$/)), '1024'),
	forwardBusArn: z.optional(
		z.string().check(z.regex(/^arn:aws:events:eu-north-1:\d{12}:event-bus\/teleward-[a-z][a-z0-9]{0,11}$/)),
	),
});

export type ProxyloomContext = z.infer<typeof Context>;

/** The stacks of one deployment. The `-registry` stack comes first so the images exist before the functions. */
export function buildApp(rawContext: Record<string, unknown>, options: { now?: Date } = {}): App {
	const context = z.parse(Context, rawContext);
	const app = new App({ defaultStackSynthesizer: new DefaultStackSynthesizer({ qualifier: CDK_QUALIFIER }) });
	// The account stays open: with a concrete account CDK would look the availability zones up, which calls AWS at
	// synth. The CLI resolves the account from the session at deploy time.
	const env = { region: REGION };
	const stackName = `proxyloom-${context.stage}`;
	const registry = new RegistryStack(app, `${stackName}-registry`, { env });
	if (context.imageTag) {
		const stack = new ProxyloomStack(app, stackName, {
			env,
			stage: context.stage,
			imageTag: context.imageTag,
			evaluatorMemoryMb: Number(context.evaluatorMemoryMb),
			...(context.forwardBusArn ? { forwardBusArn: context.forwardBusArn } : {}),
		});
		stack.addDependency(registry);
	}
	// Every role of every stack, including the ones CDK adds for its own custom resources, carries the boundary the
	// execution policy requires (`iam:PermissionsBoundary`); a role without it cannot even be created.
	iam.PermissionsBoundary.of(app).apply(
		iam.ManagedPolicy.fromManagedPolicyName(registry, 'Boundary', BOUNDARY_POLICY_NAME),
	);
	Tags.of(app).add(EXPIRES_AT_TAG, expiresAt(options.now ?? new Date(), context.ttlHours, context.graceHours));
	Tags.of(app).add('project', 'proxyloom');
	Tags.of(app).add('stage', context.stage);
	return app;
}
