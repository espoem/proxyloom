// Proves what the IAM documents of scripts/aws-oidc-policy.ts allow and deny, with `aws iam simulate-custom-policy`
// (read-only: it evaluates the documents and creates nothing). Every case names the outcome it expects; the run exits 1
// on the first surprise.
//
//   AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-simulate-policies.ts
import { execFileSync } from 'node:child_process';
import {
	boundaryArn,
	boundaryPolicy,
	deployPolicy,
	executionPolicies,
	teardownPolicy,
	type PolicyDocument,
} from './aws-oidc-policy.ts';
import { REGION } from './proxyloom-names.ts';

type Outcome = 'allowed' | 'implicitDeny' | 'explicitDeny';
type Context = Record<string, string>;

export interface Case {
	name: string;
	policy: 'execution' | 'boundary' | 'deploy' | 'teardown';
	action: string;
	resource: string;
	context?: Context;
	expect: Outcome | 'denied';
}

export const cases = (account: string): Case[] => {
	const role = (name: string) => `arn:aws:iam::${account}:role/${name}`;
	const boundary = { 'iam:PermissionsBoundary': boundaryArn(account) };
	const region = { 'aws:RequestedRegion': REGION };
	const cdk = (kind: string, qualifier = 'pxloom') => role(`cdk-${qualifier}-${kind}-role-${account}-${REGION}`);
	const arn = (service: string, resource: string) => `arn:aws:${service}:${REGION}:${account}:${resource}`;
	const tagged = (project: string) => ({ ...region, 'aws:ResourceTag/project': project });
	const other = { ...region, 'iam:PermissionsBoundary': `arn:aws:iam::${account}:policy/other` };
	return [
		// The execution policy: what CloudFormation may do for a proxyloom stack.
		{
			name: 'create a proxyloom role with the boundary',
			policy: 'execution',
			action: 'iam:CreateRole',
			resource: role('proxyloom-x'),
			context: { ...region, ...boundary },
			expect: 'allowed',
		},
		{
			name: 'create a proxyloom role without the boundary',
			policy: 'execution',
			action: 'iam:CreateRole',
			resource: role('proxyloom-x'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'create a proxyloom role with another boundary',
			policy: 'execution',
			action: 'iam:CreateRole',
			resource: role('proxyloom-x'),
			context: other,
			expect: 'denied',
		},
		{
			name: 'tag a proxyloom role (CDK tags every role it creates)',
			policy: 'execution',
			action: 'iam:TagRole',
			resource: role('proxyloom-x'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'tag the teardown role',
			policy: 'execution',
			action: 'iam:TagRole',
			resource: role('proxyloom-github-teardown'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'delete a proxyloom role that carries the boundary',
			policy: 'execution',
			action: 'iam:DeleteRole',
			resource: role('proxyloom-x'),
			context: { ...region, ...boundary },
			expect: 'allowed',
		},
		{
			name: 'write an inline policy on a role with the boundary',
			policy: 'execution',
			action: 'iam:PutRolePolicy',
			resource: role('proxyloom-x'),
			context: { ...region, ...boundary },
			expect: 'allowed',
		},
		{
			name: 'write an inline policy on a role without it',
			policy: 'execution',
			action: 'iam:PutRolePolicy',
			resource: role('proxyloom-x'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'create a role outside the proxyloom- prefix',
			policy: 'execution',
			action: 'iam:CreateRole',
			resource: role('other-x'),
			context: { ...region, ...boundary },
			expect: 'denied',
		},
		{
			name: 'create a teleward role',
			policy: 'execution',
			action: 'iam:CreateRole',
			resource: role('teleward-x'),
			context: { ...region, ...boundary },
			expect: 'explicitDeny',
		},
		{
			name: 'write a policy on a teleward CDK bootstrap role',
			policy: 'execution',
			action: 'iam:PutRolePolicy',
			resource: cdk('cfn-exec', 'tlward'),
			context: { ...region, ...boundary },
			expect: 'explicitDeny',
		},
		{
			name: 'create the deploy role again',
			policy: 'execution',
			action: 'iam:CreateRole',
			resource: role('proxyloom-github-deploy'),
			context: { ...region, ...boundary },
			expect: 'explicitDeny',
		},
		{
			name: 'rewrite the trust of the teardown role',
			policy: 'execution',
			action: 'iam:UpdateAssumeRolePolicy',
			resource: role('proxyloom-github-teardown'),
			context: { ...region, ...boundary },
			expect: 'explicitDeny',
		},
		{
			name: 'write a policy on a cdk bootstrap role of this project',
			policy: 'execution',
			action: 'iam:PutRolePolicy',
			resource: cdk('cfn-exec'),
			context: { ...region, ...boundary },
			expect: 'explicitDeny',
		},
		{
			name: 'remove the boundary from a role',
			policy: 'execution',
			action: 'iam:DeleteRolePermissionsBoundary',
			resource: role('proxyloom-x'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'swap the boundary for another',
			policy: 'execution',
			action: 'iam:PutRolePermissionsBoundary',
			resource: role('proxyloom-x'),
			context: other,
			expect: 'denied',
		},
		{
			name: 'add a version to the boundary policy',
			policy: 'execution',
			action: 'iam:CreatePolicyVersion',
			resource: boundaryArn(account),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'attach AdministratorAccess to a role',
			policy: 'execution',
			action: 'iam:AttachRolePolicy',
			resource: role('proxyloom-x'),
			context: { ...region, ...boundary, 'iam:PolicyARN': 'arn:aws:iam::aws:policy/AdministratorAccess' },
			expect: 'denied',
		},
		{
			name: 'attach the Lambda basic role to a role',
			policy: 'execution',
			action: 'iam:AttachRolePolicy',
			resource: role('proxyloom-x'),
			context: {
				...region,
				...boundary,
				'iam:PolicyARN': 'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
			},
			expect: 'allowed',
		},
		{
			name: 'delete an untagged security group',
			policy: 'execution',
			action: 'ec2:DeleteSecurityGroup',
			resource: '*',
			context: region,
			expect: 'denied',
		},
		{
			name: 'delete a project=teleward security group',
			policy: 'execution',
			action: 'ec2:DeleteSecurityGroup',
			resource: '*',
			context: tagged('teleward'),
			expect: 'explicitDeny',
		},
		{
			name: 'delete a project=proxyloom security group',
			policy: 'execution',
			action: 'ec2:DeleteSecurityGroup',
			resource: '*',
			context: tagged('proxyloom'),
			expect: 'allowed',
		},
		{
			name: 'tag an existing foreign resource',
			policy: 'execution',
			action: 'ec2:CreateTags',
			resource: '*',
			context: region,
			expect: 'denied',
		},
		{
			name: 'tag a VPC while creating it',
			policy: 'execution',
			action: 'ec2:CreateTags',
			resource: '*',
			context: { ...region, 'ec2:CreateAction': 'CreateVpc' },
			expect: 'allowed',
		},
		{
			name: 'any call in another region',
			policy: 'execution',
			action: 'sqs:CreateQueue',
			resource: `arn:aws:sqs:eu-west-1:${account}:proxyloom-q`,
			context: { 'aws:RequestedRegion': 'eu-west-1' },
			expect: 'explicitDeny',
		},
		{
			name: 'create the raw payload bucket',
			policy: 'execution',
			action: 's3:CreateBucket',
			resource: 'arn:aws:s3:::proxyloom-demo-raw',
			context: region,
			expect: 'allowed',
		},
		{
			name: 'create a bucket outside the proxyloom- prefix',
			policy: 'execution',
			action: 's3:CreateBucket',
			resource: 'arn:aws:s3:::other-demo-raw',
			context: region,
			expect: 'denied',
		},
		{
			name: 'delete an object of a teleward bucket',
			policy: 'execution',
			action: 's3:DeleteObject',
			resource: 'arn:aws:s3:::teleward-demo-assets/x',
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'create a proxyloom function',
			policy: 'execution',
			action: 'lambda:CreateFunction',
			resource: arn('lambda', 'function:proxyloom-demo-ingest'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'update a teleward function',
			policy: 'execution',
			action: 'lambda:UpdateFunctionCode',
			resource: arn('lambda', 'function:teleward-demo-alert-notifier'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'delete a teleward queue',
			policy: 'execution',
			action: 'sqs:DeleteQueue',
			resource: arn('sqs', 'teleward-demo-directory'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'delete the teleward database',
			policy: 'execution',
			action: 'rds:DeleteDBInstance',
			resource: arn('rds', 'db:teleward-demo-database'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'put a rule on the teleward bus',
			policy: 'execution',
			action: 'events:PutRule',
			resource: arn('events', 'rule/teleward-demo/directory'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'read a proxyloom parameter',
			policy: 'execution',
			action: 'ssm:GetParameter',
			resource: arn('ssm', 'parameter/proxyloom/database-password'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'read a teleward parameter',
			policy: 'execution',
			action: 'ssm:GetParameter',
			resource: arn('ssm', 'parameter/teleward/database-password'),
			context: region,
			expect: 'explicitDeny',
		},
		// The boundary: what any role a stack creates can ever do.
		{
			name: 'a stack role creates a role',
			policy: 'boundary',
			action: 'iam:CreateRole',
			resource: role('proxyloom-y'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'a stack role attaches a policy',
			policy: 'boundary',
			action: 'iam:AttachRolePolicy',
			resource: role('proxyloom-y'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'a stack role assumes the deploy role',
			policy: 'boundary',
			action: 'sts:AssumeRole',
			resource: role('proxyloom-github-deploy'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'a stack role passes the teardown role',
			policy: 'boundary',
			action: 'iam:PassRole',
			resource: role('proxyloom-github-teardown'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'a stack role writes a log group',
			policy: 'boundary',
			action: 'logs:CreateLogGroup',
			resource: '*',
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role reads a secret parameter',
			policy: 'boundary',
			action: 'ssm:GetParameters',
			resource: '*',
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role writes to the raw payload bucket',
			policy: 'boundary',
			action: 's3:PutObject',
			resource: 'arn:aws:s3:::proxyloom-demo-raw/raw/x.json',
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role writes to a bucket outside the proxyloom- prefix',
			policy: 'boundary',
			action: 's3:PutObject',
			resource: 'arn:aws:s3:::other-bucket/x',
			context: region,
			expect: 'denied',
		},
		{
			name: 'a stack role reads Cognito users',
			policy: 'boundary',
			action: 'cognito-idp:ListUsers',
			resource: '*',
			context: region,
			expect: 'denied',
		},
		{
			// The one bridge: provider.upserted forwarded to teleward's bus (docs/adr/0009), and nothing else on it.
			name: 'a stack role publishes the upserted event to the teleward bus',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: arn('events', 'event-bus/teleward-demo'),
			context: { ...region, 'events:detail-type': 'cz.espoem.proxyloom.provider.upserted.v1' },
			expect: 'allowed',
		},
		{
			name: 'a stack role publishes another event type to the teleward bus',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: arn('events', 'event-bus/teleward-demo'),
			context: { ...region, 'events:detail-type': 'cz.espoem.monitoring.alert.raised.v1' },
			expect: 'denied',
		},
		{
			// The key may be absent when a rule's target role delivers; the bus ARN alone then decides.
			name: 'a stack role publishes to the teleward bus without an event type in the request context',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: arn('events', 'event-bus/teleward-demo'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role publishes to the default bus',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: arn('events', 'event-bus/default'),
			context: { ...region, 'events:detail-type': 'cz.espoem.proxyloom.provider.upserted.v1' },
			expect: 'denied',
		},
		{
			name: 'a stack role publishes to a bus of no project',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: arn('events', 'event-bus/random-bus'),
			context: { ...region, 'events:detail-type': 'cz.espoem.proxyloom.provider.upserted.v1' },
			expect: 'denied',
		},
		{
			name: 'a stack role publishes to the bus of this project',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: arn('events', 'event-bus/proxyloom-demo'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role publishes to a teleward bus in another account',
			policy: 'boundary',
			action: 'events:PutEvents',
			resource: 'arn:aws:events:eu-north-1:999999999999:event-bus/teleward-demo',
			context: { ...region, 'events:detail-type': 'cz.espoem.proxyloom.provider.upserted.v1' },
			expect: 'denied',
		},
		{
			name: 'a stack role changes the rules of the teleward bus',
			policy: 'boundary',
			action: 'events:PutRule',
			resource: arn('events', 'rule/teleward-demo/directory'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'a stack role sends to a teleward queue',
			policy: 'boundary',
			action: 'sqs:SendMessage',
			resource: arn('sqs', 'teleward-demo-directory'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'a stack role reads a teleward queue by tag',
			policy: 'boundary',
			action: 'sqs:ReceiveMessage',
			resource: arn('sqs', 'unnamed-queue'),
			context: tagged('teleward'),
			expect: 'explicitDeny',
		},
		// The accuracy evaluation (docs/adr/0013): what the two functions do must fit the boundary, and nothing of teleward's.
		{
			name: 'a stack role stages a ground-truth file in the raw bucket',
			policy: 'boundary',
			action: 's3:PutObject',
			resource: `arn:aws:s3:::proxyloom-demo-raw-${account}/ground-truth/run/nrpzs`,
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role stores an accuracy result in the raw bucket',
			policy: 'boundary',
			action: 's3:PutObject',
			resource: `arn:aws:s3:::proxyloom-demo-raw-${account}/accuracy/run.json`,
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role starts the evaluating function',
			policy: 'boundary',
			action: 'lambda:InvokeFunction',
			resource: arn('lambda', 'function:proxyloom-demo-accuracy-eval'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'a stack role writes to a teleward bucket',
			policy: 'boundary',
			action: 's3:PutObject',
			resource: `arn:aws:s3:::teleward-demo-raw-${account}/accuracy/run.json`,
			context: region,
			expect: 'explicitDeny',
		},
		// The deploy role (GitHub OIDC, production environment).
		{
			name: 'the deploy role assumes the project deploy role',
			policy: 'deploy',
			action: 'sts:AssumeRole',
			resource: cdk('deploy'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the deploy role assumes the project lookup role',
			policy: 'deploy',
			action: 'sts:AssumeRole',
			resource: cdk('lookup'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the deploy role assumes the project cfn-exec role',
			policy: 'deploy',
			action: 'sts:AssumeRole',
			resource: cdk('cfn-exec'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the deploy role assumes a default-qualifier deploy role',
			policy: 'deploy',
			action: 'sts:AssumeRole',
			resource: cdk('deploy', 'hnb659fds'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the deploy role assumes the teleward deploy role',
			policy: 'deploy',
			action: 'sts:AssumeRole',
			resource: cdk('deploy', 'tlward'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the deploy role runs the migration function',
			policy: 'deploy',
			action: 'lambda:InvokeFunction',
			resource: arn('lambda', 'function:proxyloom-demo-migrate'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the deploy role invokes the ingest function directly',
			policy: 'deploy',
			action: 'lambda:InvokeFunction',
			resource: arn('lambda', 'function:proxyloom-demo-ingest'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the deploy role invokes a teleward function',
			policy: 'deploy',
			action: 'lambda:InvokeFunction',
			resource: arn('lambda', 'function:teleward-demo-alert-notifier'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the deploy role reads the ingest token',
			policy: 'deploy',
			action: 'ssm:GetParameter',
			resource: arn('ssm', 'parameter/proxyloom/ingest-token'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the deploy role reads the database password',
			policy: 'deploy',
			action: 'ssm:GetParameter',
			resource: arn('ssm', 'parameter/proxyloom/database-password'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the deploy role reads a teleward secret',
			policy: 'deploy',
			action: 'ssm:GetParameter',
			resource: arn('ssm', 'parameter/teleward/openrouter-api-key'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the deploy role reads a raw payload',
			policy: 'deploy',
			action: 's3:GetObject',
			resource: 'arn:aws:s3:::proxyloom-demo-raw/raw/abc.json',
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the deploy role pushes an image to a teleward repository',
			policy: 'deploy',
			action: 'ecr:PutImage',
			resource: arn('ecr', 'repository/teleward/web'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the deploy role reads a teleward stack',
			policy: 'deploy',
			action: 'cloudformation:DescribeStacks',
			resource: arn('cloudformation', 'stack/teleward-demo/1'),
			context: region,
			expect: 'explicitDeny',
		},
		// The teardown role (scheduled, production-teardown environment).
		{
			name: 'the teardown role deletes a proxyloom stack',
			policy: 'teardown',
			action: 'cloudformation:DeleteStack',
			resource: arn('cloudformation', 'stack/proxyloom-demo/1'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the teardown role deletes the CDK toolkit stack',
			policy: 'teardown',
			action: 'cloudformation:DeleteStack',
			resource: arn('cloudformation', 'stack/proxyloom-toolkit/1'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes the CDK toolkit bucket',
			policy: 'teardown',
			action: 's3:DeleteBucket',
			resource: `arn:aws:s3:::cdk-pxloom-assets-${account}-eu-north-1`,
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes a CDK toolkit repository',
			policy: 'teardown',
			action: 'ecr:DeleteRepository',
			resource: arn('ecr', `repository/cdk-pxloom-container-assets-${account}-eu-north-1`),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes a teleward stack',
			policy: 'teardown',
			action: 'cloudformation:DeleteStack',
			resource: arn('cloudformation', 'stack/teleward-demo/1'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes a project=teleward security group',
			policy: 'teardown',
			action: 'ec2:DeleteSecurityGroup',
			resource: arn('ec2', 'security-group/sg-0abc'),
			context: tagged('teleward'),
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes a project=proxyloom security group',
			policy: 'teardown',
			action: 'ec2:DeleteSecurityGroup',
			resource: arn('ec2', 'security-group/sg-0abc'),
			context: tagged('proxyloom'),
			expect: 'allowed',
		},
		{
			name: 'the teardown role deletes an untagged security group',
			policy: 'teardown',
			action: 'ec2:DeleteSecurityGroup',
			resource: arn('ec2', 'security-group/sg-0abc'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the teardown role snapshots the proxyloom database',
			policy: 'teardown',
			action: 'rds:CreateDBSnapshot',
			resource: arn('rds', 'db:proxyloom-demo-db'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the teardown role snapshots the teleward database',
			policy: 'teardown',
			action: 'rds:CreateDBSnapshot',
			resource: arn('rds', 'db:teleward-demo-database'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes a proxyloom log group',
			policy: 'teardown',
			action: 'logs:DeleteLogGroup',
			resource: arn('logs', 'log-group:/proxyloom/proxyloom-demo/normalizer'),
			context: region,
			expect: 'allowed',
		},
		{
			name: 'the teardown role deletes a teleward log group',
			policy: 'teardown',
			action: 'logs:DeleteLogGroup',
			resource: arn('logs', 'log-group:/teleward/teleward-demo/alert-notifier'),
			context: region,
			expect: 'explicitDeny',
		},
		{
			name: 'the teardown role deletes an unrelated log group',
			policy: 'teardown',
			action: 'logs:DeleteLogGroup',
			resource: arn('logs', 'log-group:/aws/lambda/other-function'),
			context: region,
			expect: 'denied',
		},
		{
			name: 'the teardown role passes the project cfn-exec role to CloudFormation',
			policy: 'teardown',
			action: 'iam:PassRole',
			resource: cdk('cfn-exec'),
			context: { ...region, 'iam:PassedToService': 'cloudformation.amazonaws.com' },
			expect: 'allowed',
		},
		{
			name: 'the teardown role passes the teleward cfn-exec role',
			policy: 'teardown',
			action: 'iam:PassRole',
			resource: cdk('cfn-exec', 'tlward'),
			context: { ...region, 'iam:PassedToService': 'cloudformation.amazonaws.com' },
			expect: 'explicitDeny',
		},
	];
};

/** Condition keys IAM evaluates as lists, so the simulator must pass them as `stringList`. */
const MULTI_VALUED_KEYS = new Set(['events:detail-type']);

const documents = (account: string): Record<Case['policy'], PolicyDocument[]> => ({
	execution: executionPolicies(account).map((policy) => policy.document),
	boundary: [boundaryPolicy(account)],
	deploy: [deployPolicy(account)],
	teardown: [teardownPolicy(account)],
});

function decision(account: string, test: Case): string {
	const context = Object.entries(test.context ?? {}).map(
		([key, value]) =>
			`ContextKeyName=${key},ContextKeyValues=${value},ContextKeyType=${MULTI_VALUED_KEYS.has(key) ? 'stringList' : 'string'}`,
	);
	const out = execFileSync(
		'aws',
		[
			'iam',
			'simulate-custom-policy',
			'--policy-input-list',
			...documents(account)[test.policy].map((document) => JSON.stringify(document)),
			'--action-names',
			test.action,
			'--resource-arns',
			test.resource,
			...(context.length > 0 ? ['--context-entries', ...context] : []),
			'--query',
			'EvaluationResults[0].EvalDecision',
			'--output',
			'text',
		],
		{ encoding: 'utf8' },
	);
	return out.trim();
}

const matches = (expected: Case['expect'], actual: string) =>
	expected === 'denied' ? /Deny$/i.test(actual) : actual.toLowerCase() === expected.toLowerCase();

if (import.meta.main) {
	const account = execFileSync('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'], {
		encoding: 'utf8',
	}).trim();
	let failed = 0;
	for (const test of cases(account)) {
		const actual = decision(account, test);
		const ok = matches(test.expect, actual);
		if (!ok) failed++;
		console.log(`${ok ? 'ok  ' : 'FAIL'} ${actual.padEnd(13)} (${test.expect}) ${test.policy}: ${test.name}`);
	}
	process.exitCode = failed === 0 ? 0 : 1;
}
