import { Validations, type App, type Stack } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';

const MANAGED_POLICY_REASON =
	'An AWS managed policy that AWS documents for this role (Lambda logging, Lambda network interfaces, SQS polling); a hand-copied policy would drift from it.';

/** The AwsSolutions rules this deployment breaks on purpose, each with the reason. Applied per stack by `registerNag`. */
export const ACCEPTED: Record<string, { id: string; reason: string }[]> = {
	'proxyloom-demo': [
		{
			id: 'AwsSolutions-VPC7',
			reason:
				'A flow log is a billed CloudWatch ingest on a disposable one-hour VPC with no internet route; the database is private and the functions log their own calls.',
		},
		{
			id: 'AwsSolutions-EC23',
			reason:
				'The rule cannot read an ingress whose source is another security group (a token). The only ingress on the endpoint group is 443 from the Lambda group, and proxyloom-stack.spec.ts asserts that no 0.0.0.0/0 ingress exists.',
		},
		{
			id: 'AwsSolutions-RDS3',
			reason: 'Single-AZ on purpose: a demo database that lives one to four hours; multi-AZ doubles the instance cost.',
		},
		{
			id: 'AwsSolutions-RDS10',
			reason: 'Deletion protection would block the teardown; it takes a snapshot first instead.',
		},
		{
			id: 'AwsSolutions-RDS11',
			reason:
				'The default port is not a control for a database whose security group and password are the control; a custom port needs a config change on every client for nothing.',
		},
		{
			id: 'AwsSolutions-RDS13',
			reason:
				'The teardown snapshots the instance explicitly; point-in-time backups of a one-hour database are not wanted.',
		},
		{
			id: 'AwsSolutions-S1',
			reason:
				'Access logs of a bucket that holds public open data for at most 30 days would need a second bucket; S3 data events are not recorded for a disposable demo.',
		},
		{
			id: 'AwsSolutions-SQS3',
			reason:
				'The upserted-probe queue is a read-only copy for the deploy smoke, which deletes what it reads; a message left in it expires after a day. A dead-letter queue would only hold copies of copies.',
		},
		{
			id: 'AwsSolutions-IAM5',
			reason:
				'Wildcards CDK generates for grants it owns: the objects of the raw bucket under raw/ (PutObject), the actions of the auto-delete function on its bucket, and the ECR and ENI actions of the managed Lambda policies. Each is limited to this stack by name and prefix, and the permissions boundary caps the role.',
		},
		...[
			'service-role/AWSLambdaBasicExecutionRole',
			'service-role/AWSLambdaVPCAccessExecutionRole',
			'service-role/AWSLambdaSQSQueueExecutionRole',
		].map((policy) => ({
			id: `AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/${policy}]`,
			reason: MANAGED_POLICY_REASON,
		})),
		{
			id: 'AwsSolutions-L1',
			reason:
				"The custom-resource functions CDK adds (auto-delete, default security group) use the runtime of the CDK release, which cdk-nag's list may lag. The project's own functions are container images.",
		},
	],
	'proxyloom-demo-registry': [
		{
			id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
			reason: MANAGED_POLICY_REASON,
		},
		{
			id: 'AwsSolutions-L1',
			reason: 'The auto-delete-images function CDK adds uses the runtime of the CDK release.',
		},
	],
};

/** Runs the AwsSolutions pack against every stack at synth; an unacknowledged finding fails the synth. */
export function registerNag(app: App): void {
	Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
	for (const [name, rules] of Object.entries(ACCEPTED)) {
		const stack = app.node.tryFindChild(name) as Stack | undefined;
		if (!stack) continue;
		for (const rule of rules) Validations.of(stack).acknowledge(rule);
	}
}
