// The IAM documents the one-time OIDC bootstrap creates (scripts/aws-bootstrap-oidc.ts, docs/runbooks/production.md).
// Pure functions, so a test can read every statement before anyone runs the bootstrap, and `aws accessanalyzer
// validate-policy` can check each document offline (the runbook lists the command).
import { PROVIDER_UPSERTED_TYPE, REGION } from './proxyloom-names.ts';

export const REPOSITORY = 'espoem/proxyloom';
/**
 * The `sub` claim prefix GitHub sends for this repository. The repository uses the immutable subject format
 * (`gh api repos/espoem/proxyloom/actions/oidc/customization/sub` shows `use_immutable_subject: true`), which names the
 * owner and the repository by name and numeric id, so a renamed or recreated repository cannot match.
 */
export const SUBJECT_PREFIX = 'repo:espoem@16621517/proxyloom@1475822153';
const OIDC_HOST = 'token.actions.githubusercontent.com';
export const DEPLOY_ROLE_NAME = 'proxyloom-github-deploy';
export const TEARDOWN_ROLE_NAME = 'proxyloom-github-teardown';
/**
 * The CDK bootstrap qualifier and toolkit stack of this project (infra/cdk/cdk.json uses the same two values). They
 * are not the defaults, so teleward's CDK project in the same account has its own bootstrap roles and bucket and the
 * deploy role of this repository cannot reach them. The qualifier cannot be changed cheaply after the bootstrap.
 */
export const CDK_QUALIFIER = 'pxloom';
export const TOOLKIT_STACK_NAME = 'proxyloom-toolkit';
/** The managed policy every IAM role of the stacks must carry as its permissions boundary (created by the bootstrap). */
export const BOUNDARY_POLICY_NAME = 'proxyloom-boundary';
/** The environment of the deploy role: a required reviewer, and deployments from `main` only (runbook step 4). */
export const DEPLOY_SUBJECT = 'environment:production';
/** The workflow files that may assume each role, from `main` only (the `job_workflow_ref` claim). */
/** The CloudEvent type (EventBridge detail-type) of the only event the bridge may publish to teleward. */

export const DEPLOY_WORKFLOW = 'deploy.yml';
export const TEARDOWN_WORKFLOW = 'teardown.yml';
/** The environment of the teardown role: no reviewer (the schedule cannot wait for one), `main` only. */
export const TEARDOWN_SUBJECT = 'environment:production-teardown';

export interface Statement {
	Sid: string;
	Effect: 'Allow' | 'Deny';
	Action?: string[];
	NotAction?: string[];
	Resource?: string[] | string;
	NotResource?: string[];
	Condition?: Record<string, Record<string, string | string[]>>;
}

export interface PolicyDocument {
	Version: '2012-10-17';
	Statement: Statement[];
}

/** A role's trust policy: a statement names a principal and takes no resource (IAM rejects `Resource` here). */
export interface TrustStatement {
	Sid: string;
	Effect: 'Allow';
	Principal: { Federated: string };
	Action: string[];
	Condition: Record<string, Record<string, string>>;
}

export interface TrustDocument {
	Version: '2012-10-17';
	Statement: TrustStatement[];
}

const ACCOUNT = /^\d{12}$/;
const assertAccount = (account: string) => {
	if (!ACCOUNT.test(account)) throw new Error('The account id must be 12 digits');
};

const providerArn = (account: string) => `arn:aws:iam::${account}:oidc-provider/${OIDC_HOST}`;

/**
 * Who may assume a role: a GitHub Actions run of this repository, in exactly the one deployment environment, of
 * exactly one workflow file on `main`, through the account's GitHub OIDC provider. The audience is pinned too. The
 * environment's branch policy (runbook step 5) is a second lock; this one is in the role itself, so a branch that
 * declares the environment, or a different workflow file on `main`, is refused by AWS without any GitHub setting.
 */
export function trustPolicy(account: string, subject: string, workflow: string): TrustDocument {
	assertAccount(account);
	if (!/^environment:[a-z][a-z0-9-]*$/.test(subject)) throw new Error('Unsupported subject');
	if (!/^[a-z][a-z0-9-]*\.yml$/.test(workflow)) throw new Error('Unsupported workflow file');
	return {
		Version: '2012-10-17',
		Statement: [
			{
				Sid: 'GitHubActionsOidc',
				Effect: 'Allow',
				Principal: { Federated: providerArn(account) },
				Action: ['sts:AssumeRoleWithWebIdentity'],
				Condition: {
					StringEquals: {
						[`${OIDC_HOST}:aud`]: 'sts.amazonaws.com',
						[`${OIDC_HOST}:sub`]: `${SUBJECT_PREFIX}:${subject}`,
						[`${OIDC_HOST}:ref`]: 'refs/heads/main',
						[`${OIDC_HOST}:job_workflow_ref`]: `${REPOSITORY}/.github/workflows/${workflow}@refs/heads/main`,
					},
				},
			},
		],
	};
}

const regionLock = (): Statement => ({
	Sid: 'OnlyEuNorth1',
	Effect: 'Deny',
	// IAM and STS are global; everything else must be asked of eu-north-1.
	NotAction: ['sts:*', 'iam:*'],
	Resource: '*',
	Condition: { StringNotEquals: { 'aws:RequestedRegion': REGION } },
});

const arn = (service: string, account: string, resource: string) =>
	`arn:aws:${service}:${REGION}:${account}:${resource}`;

/** A regional service ARN in this account and region (shared with `aws-simulate-policies.ts`). */
export const serviceArn = arn;

export const roleArn = (account: string, name: string) => `arn:aws:iam::${account}:role/${name}`;

/** A CDK bootstrap role ARN; `qualifier` defaults to this project's (`CDK_QUALIFIER`). */
export const cdkRoleArn = (account: string, kind: string, qualifier: string = CDK_QUALIFIER) =>
	`arn:aws:iam::${account}:role/cdk-${qualifier}-${kind}-role-${account}-${REGION}`;

const cdkRole = (account: string, kind: string) => cdkRoleArn(account, kind);

export const boundaryArn = (account: string) => `arn:aws:iam::${account}:policy/${BOUNDARY_POLICY_NAME}`;

const project = { StringEquals: { 'aws:ResourceTag/project': 'proxyloom' } };

/** The other project that shares this account. Nothing here may touch it (docs/adr/0009). */
export const OTHER_PROJECT = 'teleward';
/** The other project's CDK qualifier: its bootstrap resources are named `cdk-tlward-*`, its parameter `/cdk-bootstrap/tlward/*`. */
export const OTHER_QUALIFIER = 'tlward';

/**
 * Every ARN shape in which teleward can own a resource whose name appears in the ARN. IAM rejects a wildcard in the
 * service segment ("Resource vendor must be fully qualified") and, for IAM itself, a resource path that does not start
 * with a known type (`role/`, `policy/`, `instance-profile/`, ...), so each service and resource type is spelled out
 * after the AWS Service Authorization Reference. The services come from teleward's CDK app (infra/cdk) and its
 * execution policy, plus the CDK bootstrap. EC2, Cognito and Application Auto Scaling name nothing in their ARNs
 * (ids only): the tag deny covers them. Teleward creates no SNS topic, Secrets Manager secret, KMS alias or Lambda
 * layer of its own (the ADOT layer belongs to another account).
 */
const TELEWARD_ARNS = (name: string): string[] => [
	`arn:aws:cloudformation:*:*:stack/*${name}*`,
	...['role', 'policy', 'instance-profile'].map((type) => `arn:aws:iam::*:${type}/*${name}*`),
	`arn:aws:s3:::*${name}*`,
	`arn:aws:ecr:*:*:repository/*${name}*`,
	`arn:aws:ssm:*:*:parameter/*${name}*`,
	`arn:aws:lambda:*:*:function:*${name}*`,
	`arn:aws:sqs:*:*:*${name}*`,
	...['event-bus', 'rule', 'archive'].map((type) => `arn:aws:events:*:*:${type}/*${name}*`),
	`arn:aws:logs:*:*:log-group:*${name}*`,
	...['db', 'snapshot', 'subgrp', 'og', 'pg', 'cluster', 'cluster-pg', 'cluster-snapshot'].map(
		(type) => `arn:aws:rds:*:*:${type}:*${name}*`,
	),
	...['cluster', 'service', 'task-definition', 'task', 'capacity-provider'].map(
		(type) => `arn:aws:ecs:*:*:${type}/*${name}*`,
	),
	...['loadbalancer', 'targetgroup', 'listener', 'listener-rule'].map(
		(type) => `arn:aws:elasticloadbalancing:*:*:${type}/*${name}*`,
	),
	`arn:aws:cloudwatch:*:*:alarm:*${name}*`,
];

/** The qualifier names only CDK bootstrap resources (the toolkit stack is `teleward-toolkit`): a bucket, a repository, roles, a parameter. */
const BOOTSTRAP_ARNS = (name: string): string[] => [
	`arn:aws:iam::*:role/*${name}*`,
	`arn:aws:iam::*:policy/*${name}*`,
	`arn:aws:s3:::*${name}*`,
	`arn:aws:ecr:*:*:repository/*${name}*`,
	`arn:aws:ssm:*:*:parameter/*${name}*`,
];

/**
 * An explicit Deny on everything that belongs to teleward: any ARN naming it (stacks, roles, functions, queues, buses,
 * parameters, log groups, repositories, buckets, its CDK bootstrap resources) and anything tagged `project=teleward`.
 * An explicit Deny beats every Allow, so no policy of this repository can be widened into the other project by
 * accident. `except` lists the actions that stay open, for the one deliberate bridge of the boundary (publishing to its
 * bus).
 */
export const denyTheOtherProject = (except: string[] = []): Statement[] => [
	{
		Sid: 'NothingOfTheOtherProjectByName',
		Effect: 'Deny',
		...(except.length > 0 ? { NotAction: except } : { Action: ['*'] }),
		Resource: [...TELEWARD_ARNS(OTHER_PROJECT), ...BOOTSTRAP_ARNS(OTHER_QUALIFIER)],
	},
	{
		// With an exception, the tag deny spares the other project's buses by resource (their own name deny above still
		// allows only `except`), because a Deny with NotAction and a tag condition leaves actions open (Access Analyzer
		// DENY_NOTACTION_WITH_UNSUPPORTED_TAG_CONDITION_KEY_FOR_SERVICE).
		Sid: 'NothingOfTheOtherProjectByTag',
		Effect: 'Deny',
		Action: ['*'],
		...(except.length > 0 ? { NotResource: [`arn:aws:events:*:*:event-bus/${OTHER_PROJECT}-*`] } : { Resource: '*' }),
		Condition: { StringEquals: { 'aws:ResourceTag/project': OTHER_PROJECT } },
	},
];

/**
 * What a deploy needs, and nothing more. CloudFormation and the resources of the stacks are touched by the CDK
 * bootstrap roles (which the deploy role may only assume, by name, in this account and region); this role itself
 * pushes images, reads the stack outputs, runs the migration function and the post-deploy smoke steps against the
 * bucket, the queues and the log group of `proxyloom-*` stacks. The CDK execution role is the scoped policy of
 * `executionPolicies`, not an administrator.
 */
export function deployPolicy(account: string): PolicyDocument {
	assertAccount(account);
	return {
		Version: '2012-10-17',
		Statement: [
			regionLock(),
			...denyTheOtherProject(),
			{
				// Not the cfn-exec role: CloudFormation uses that one itself, and this role may not.
				Sid: 'AssumeTheCdkBootstrapRoles',
				Effect: 'Allow',
				Action: ['sts:AssumeRole'],
				Resource: ['deploy', 'file-publishing', 'image-publishing'].map((kind) => cdkRole(account, kind)),
			},
			{ Sid: 'EcrLogin', Effect: 'Allow', Action: ['ecr:GetAuthorizationToken'], Resource: '*' },
			{
				Sid: 'EcrPushProxyloomRepositories',
				Effect: 'Allow',
				Action: [
					'ecr:BatchCheckLayerAvailability',
					'ecr:BatchGetImage',
					'ecr:CompleteLayerUpload',
					'ecr:DescribeImages',
					'ecr:GetDownloadUrlForLayer',
					'ecr:InitiateLayerUpload',
					'ecr:PutImage',
					'ecr:UploadLayerPart',
				],
				Resource: [arn('ecr', account, 'repository/proxyloom/*')],
			},
			{
				// Names only, never values: the deploy checks the secret parameters exist before it starts.
				Sid: 'CheckSecretParametersExist',
				Effect: 'Allow',
				Action: ['ssm:DescribeParameters'],
				Resource: '*',
			},
			{
				// The smoke posts a batch to the ingest API with the real token, which it reads here and masks. The default
				// SSM key admits any principal of the account that SSM itself decrypts for.
				Sid: 'ReadTheIngestToken',
				Effect: 'Allow',
				Action: ['ssm:GetParameter'],
				Resource: [arn('ssm', account, 'parameter/proxyloom/ingest-token')],
			},
			{
				Sid: 'ReadStackOutputs',
				Effect: 'Allow',
				Action: ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents'],
				Resource: [arn('cloudformation', account, 'stack/proxyloom-*/*')],
			},
			{
				// The deploy refuses to start unless the role that tears the stack down again exists (deploy.yml, `armed`).
				Sid: 'ConfirmTheTeardownRoleExists',
				Effect: 'Allow',
				Action: ['iam:GetRole'],
				Resource: [`arn:aws:iam::${account}:role/${TEARDOWN_ROLE_NAME}`],
			},
			{
				// The database has no route from the runner, so the migrations run inside the VPC as a function.
				Sid: 'RunTheMigrations',
				Effect: 'Allow',
				Action: ['lambda:InvokeFunction'],
				Resource: [arn('lambda', account, 'function:proxyloom-*-migrate')],
			},
			{
				Sid: 'SmokeRawPayload',
				Effect: 'Allow',
				Action: ['s3:GetObject', 's3:ListBucket'],
				Resource: ['arn:aws:s3:::proxyloom-*', 'arn:aws:s3:::proxyloom-*/raw/*'],
			},
			{
				Sid: 'SmokeQueues',
				Effect: 'Allow',
				Action: ['sqs:GetQueueAttributes', 'sqs:ReceiveMessage', 'sqs:DeleteMessage'],
				Resource: [arn('sqs', account, 'proxyloom-*')],
			},
			{
				// The normalizer writes one log line per record; the smoke reads it back to prove the record was applied.
				Sid: 'SmokeNormalizerLog',
				Effect: 'Allow',
				Action: ['logs:FilterLogEvents'],
				// `*` also matches the `:*` stream suffix, so one entry covers the group ARN with and without it.
				Resource: [arn('logs', account, 'log-group:/proxyloom/*')],
			},
		],
	};
}

/**
 * What the teardown needs: delete `proxyloom-*` stacks, snapshot their database and sweep what a stack delete leaves
 * behind (the security groups a VPC function keeps busy for a while, and log groups no template declares). Every
 * delete is limited by the `project=proxyloom` tag or by a `proxyloom` name prefix, so a job holding this role cannot
 * remove another project's resource, and an explicit Deny covers everything of teleward. A leftover that carries no
 * tag is therefore not deletable here: the teardown reports it and exits non-zero, and the runbook has the command.
 */
export function teardownPolicy(account: string): PolicyDocument {
	assertAccount(account);
	return {
		Version: '2012-10-17',
		Statement: [
			regionLock(),
			...denyTheOtherProject(),
			{
				// `proxyloom-toolkit` matches `proxyloom-*`: without this the hourly role could delete the CDK bootstrap and
				// with it every later deploy.
				Sid: 'NeverTheCdkToolkit',
				Effect: 'Deny',
				Action: ['cloudformation:*', 's3:*', 'ecr:*'],
				Resource: [
					arn('cloudformation', account, `stack/${TOOLKIT_STACK_NAME}/*`),
					`arn:aws:s3:::cdk-${CDK_QUALIFIER}-*`,
					`arn:aws:s3:::cdk-${CDK_QUALIFIER}-*/*`,
					arn('ecr', account, `repository/cdk-${CDK_QUALIFIER}-*`),
				],
			},
			{
				Sid: 'StacksOfTheProject',
				Effect: 'Allow',
				Action: ['cloudformation:DeleteStack', 'cloudformation:DescribeStacks', 'cloudformation:ListStackResources'],
				Resource: [arn('cloudformation', account, 'stack/proxyloom-*/*')],
			},
			// DescribeStacks without a stack name (the teardown's scan) is authorized as cloudformation:ListStacks.
			{
				Sid: 'ListStacks',
				Effect: 'Allow',
				Action: ['cloudformation:DescribeStacks', 'cloudformation:ListStacks'],
				Resource: '*',
			},
			{
				Sid: 'PassTheCdkExecutionRole',
				Effect: 'Allow',
				Action: ['iam:PassRole'],
				Resource: [cdkRole(account, 'cfn-exec')],
				Condition: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
			},
			{
				Sid: 'SnapshotTheDatabase',
				Effect: 'Allow',
				Action: ['rds:CreateDBSnapshot', 'rds:AddTagsToResource'],
				Resource: [arn('rds', account, 'db:proxyloom-*'), arn('rds', account, 'snapshot:proxyloom-*')],
			},
			{
				Sid: 'DescribeWhatItMayRemove',
				Effect: 'Allow',
				Action: [
					'ec2:DescribeNetworkInterfaces',
					'ec2:DescribeSecurityGroups',
					'logs:DescribeLogGroups',
					// The sweep finds leftovers by tag, because a deleted or half-created stack has no outputs.
					'tag:GetResources',
					'rds:DescribeDBInstances',
					'rds:DescribeDBSnapshots',
				],
				Resource: '*',
			},
			{
				// Lambda keeps the network interfaces of a VPC function for a while after the function is gone, and the
				// groups they use stay until then.
				Sid: 'DeleteTaggedSecurityGroups',
				Effect: 'Allow',
				Action: ['ec2:DeleteSecurityGroup'],
				Resource: [arn('ec2', account, 'security-group/*')],
				Condition: project,
			},
			{
				// Lambda sometimes leaves a deleted VPC function's interface `available` for longer than the three passes, and
				// it holds the subnet and the security group. An interface carries no project tag; the script deletes only
				// `available` ones described `AWS Lambda VPC ENI-proxyloom-<stage>-…`, and an attached one cannot be deleted.
				Sid: 'DeleteDetachedFunctionInterfaces',
				Effect: 'Allow',
				Action: ['ec2:DeleteNetworkInterface'],
				Resource: [arn('ec2', account, 'network-interface/*')],
			},
			{
				// The functions log to `/proxyloom/*` groups the stack owns; CDK's own custom-resource Lambda functions leave
				// `/aws/lambda/proxyloom-*` groups behind.
				Sid: 'DeleteLogGroupsOfTheProject',
				Effect: 'Allow',
				Action: ['logs:DeleteLogGroup'],
				Resource: [
					arn('logs', account, 'log-group:/proxyloom/*'),
					arn('logs', account, 'log-group:/aws/lambda/proxyloom-*'),
				],
			},
		],
	};
}

/**
 * The CloudFormation execution policy `cdk bootstrap --cloudformation-execution-policies` takes instead of
 * `AdministratorAccess`. It covers the services the two stacks use, scoped to `proxyloom` names and this region (docs/
 * adr/0009). Each managed policy holds at most 6,144 characters, so it is three documents: two of allowances and one explicit Deny of everything of teleward. IAM stays narrow: roles
 * only by the `proxyloom-*` name, and only the AWS managed policies the stacks attach.
 */
export function executionPolicies(account: string): { name: string; document: PolicyDocument }[] {
	assertAccount(account);
	const roles = `arn:aws:iam::${account}:role/proxyloom-*`;
	const boundary = boundaryArn(account);
	const attachable = [
		'service-role/AWSLambdaBasicExecutionRole',
		'service-role/AWSLambdaVPCAccessExecutionRole',
		'service-role/AWSLambdaSQSQueueExecutionRole',
	].map((name) => `arn:aws:iam::aws:policy/${name}`);
	const first: Statement[] = [
		regionLock(),
		{
			Sid: 'Network',
			Effect: 'Allow',
			Action: [
				'ec2:AssociateRouteTable',
				'ec2:AuthorizeSecurityGroupEgress',
				'ec2:AuthorizeSecurityGroupIngress',
				'ec2:CreateRouteTable',
				'ec2:CreateSecurityGroup',
				'ec2:CreateSubnet',
				'ec2:CreateVpc',
				'ec2:CreateVpcEndpoint',
				'ec2:DescribeAccountAttributes',
				'ec2:DescribeAvailabilityZones',
				'ec2:DescribeNetworkInterfaces',
				'ec2:DescribePrefixLists',
				'ec2:DescribeRouteTables',
				'ec2:DescribeSecurityGroupRules',
				'ec2:DescribeSecurityGroups',
				'ec2:DescribeSubnets',
				'ec2:DescribeVpcAttribute',
				'ec2:DescribeVpcEndpointServices',
				'ec2:DescribeVpcEndpoints',
				'ec2:DescribeVpcs',
				'ec2:DisassociateRouteTable',
				'ec2:ModifySubnetAttribute',
				'ec2:ModifyVpcAttribute',
				'ec2:ModifyVpcEndpoint',
				'ec2:UpdateSecurityGroupRuleDescriptionsEgress',
				'ec2:UpdateSecurityGroupRuleDescriptionsIngress',
			],
			Resource: '*',
		},
		{
			// The deletes that IAM can limit by tag are limited to what carries `project=proxyloom` (CloudFormation tags what
			// it creates with the stack's tags), so a stack cannot delete another project's VPC or security group.
			Sid: 'NetworkDeletesOfTheProject',
			Effect: 'Allow',
			Action: [
				'ec2:DeleteRouteTable',
				'ec2:DeleteTags',
				'ec2:DeleteSecurityGroup',
				'ec2:DeleteSubnet',
				'ec2:DeleteVpc',
				'ec2:DeleteVpcEndpoints',
				'ec2:RevokeSecurityGroupEgress',
				'ec2:RevokeSecurityGroupIngress',
			],
			Resource: '*',
			Condition: project,
		},
		{
			// Every deploy pass rewrites `expires-at`, so CloudFormation retags the project's own network resources. The
			// `project` tag itself cannot change: a resource stays in its project.
			Sid: 'RetagTheProject',
			Effect: 'Allow',
			Action: ['ec2:CreateTags'],
			Resource: '*',
			Condition: {
				StringEquals: { 'aws:ResourceTag/project': 'proxyloom' },
				StringEqualsIfExists: { 'aws:RequestTag/project': 'proxyloom' },
			},
		},
		{
			// Tags are written only while a resource is created: the tag cannot be put on another project's resource to make
			// the teardown role's tag condition match it.
			Sid: 'TagWhileCreating',
			Effect: 'Allow',
			Action: ['ec2:CreateTags'],
			Resource: '*',
			Condition: {
				StringEquals: {
					'ec2:CreateAction': [
						'CreateRouteTable',
						'CreateSecurityGroup',
						'CreateSubnet',
						'CreateVpc',
						'CreateVpcEndpoint',
					],
				},
			},
		},
		{
			Sid: 'Database',
			Effect: 'Allow',
			Action: [
				'rds:AddTagsToResource',
				'rds:CreateDBInstance',
				'rds:CreateDBSubnetGroup',
				'rds:DeleteDBInstance',
				'rds:DeleteDBSubnetGroup',
				'rds:DescribeDBInstances',
				'rds:DescribeDBSubnetGroups',
				'rds:ListTagsForResource',
				'rds:ModifyDBInstance',
				'rds:ModifyDBSubnetGroup',
				'rds:RemoveTagsFromResource',
			],
			Resource: [
				arn('rds', account, 'db:proxyloom-*'),
				arn('rds', account, 'subgrp:*'),
				arn('rds', account, 'og:*'),
				arn('rds', account, 'pg:*'),
			],
		},
		{
			// The RDS storage is encrypted with the AWS managed key; RDS asks for a grant on it for this account.
			Sid: 'DatabaseKey',
			Effect: 'Allow',
			Action: ['kms:CreateGrant', 'kms:DescribeKey'],
			Resource: arn('kms', account, 'key/*'),
			Condition: { StringEquals: { 'kms:ViaService': `rds.${REGION}.amazonaws.com` } },
		},
		{
			Sid: 'Containers',
			Effect: 'Allow',
			Action: [
				'ecr:BatchDeleteImage',
				'ecr:BatchGetImage',
				'ecr:CreateRepository',
				'ecr:DeleteLifecyclePolicy',
				'ecr:DeleteRepository',
				'ecr:DeleteRepositoryPolicy',
				'ecr:DescribeRepositories',
				'ecr:GetDownloadUrlForLayer',
				'ecr:GetLifecyclePolicy',
				'ecr:GetRepositoryPolicy',
				'ecr:ListImages',
				'ecr:ListTagsForResource',
				'ecr:PutImageScanningConfiguration',
				'ecr:PutImageTagMutability',
				'ecr:PutLifecyclePolicy',
				'ecr:SetRepositoryPolicy',
				'ecr:TagResource',
				'ecr:UntagResource',
			],
			Resource: arn('ecr', account, 'repository/proxyloom/*'),
		},
		{
			// Buckets are named `proxyloom-*`; the auto-delete function empties one before CloudFormation removes it.
			Sid: 'RawPayloadBucket',
			Effect: 'Allow',
			Action: [
				's3:CreateBucket',
				's3:DeleteBucket',
				's3:DeleteBucketPolicy',
				's3:DeleteObject',
				's3:DeleteObjectVersion',
				's3:GetBucketPolicy',
				's3:GetBucketPublicAccessBlock',
				's3:GetBucketTagging',
				's3:GetEncryptionConfiguration',
				's3:GetLifecycleConfiguration',
				's3:ListBucket',
				's3:ListBucketVersions',
				's3:PutBucketOwnershipControls',
				's3:PutBucketPolicy',
				's3:PutBucketPublicAccessBlock',
				's3:PutBucketTagging',
				's3:PutEncryptionConfiguration',
				's3:PutLifecycleConfiguration',
			],
			Resource: ['arn:aws:s3:::proxyloom-*', 'arn:aws:s3:::proxyloom-*/*'],
		},
		{
			// The read handlers of these resource types call these on every pass (each pass rewrites expires-at), whatever
			// the template sets; they only read. From the type schemas (`aws cloudformation describe-type`), 2026-12-10.
			Sid: 'HandlerReads',
			Effect: 'Allow',
			Action: [
				'ec2:DescribeInternetGateways',
				'ec2:DescribeNetworkAcls',
				'ec2:DescribeVpcEncryptionControls',
				'lambda:GetFunctionCodeSigningConfig',
				'lambda:GetFunctionRecursionConfig',
				'lambda:GetFunctionScalingConfig',
				'lambda:GetRuntimeManagementConfig',
				'logs:DescribeIndexPolicies',
				'logs:DescribeResourcePolicies',
				'logs:GetDataProtectionPolicy',
			],
			Resource: '*',
		},
		{
			// The same for the S3 bucket read handler, on the project's buckets only.
			Sid: 'BucketHandlerReads',
			Effect: 'Allow',
			Action: [
				's3:GetAccelerateConfiguration',
				's3:GetAnalyticsConfiguration',
				's3:GetBucketAbac',
				's3:GetBucketCORS',
				's3:GetBucketDefaultStorageClass',
				's3:GetBucketLogging',
				's3:GetBucketMetadataTableConfiguration',
				's3:GetBucketNotification',
				's3:GetBucketObjectLockConfiguration',
				's3:GetBucketOwnershipControls',
				's3:GetBucketVersioning',
				's3:GetBucketWebsite',
				's3:GetIntelligentTieringConfiguration',
				's3:GetInventoryConfiguration',
				's3:GetMetricsConfiguration',
				's3:GetReplicationConfiguration',
				's3:ListTagsForResource',
			],
			Resource: 'arn:aws:s3:::proxyloom-*',
		},
	];
	const second: Statement[] = [
		regionLock(),
		{
			// A role may be created, and its policies and trust written, only while it carries the project's permissions
			// boundary, so nothing a stack creates can hold more than the boundary allows (an inline `Action: *` included).
			Sid: 'RolesWithTheBoundary',
			Effect: 'Allow',
			Action: [
				'iam:CreateRole',
				'iam:DeleteRole',
				'iam:DeleteRolePolicy',
				'iam:DetachRolePolicy',
				'iam:PutRolePermissionsBoundary',
				'iam:PutRolePolicy',
				'iam:UpdateAssumeRolePolicy',
				'iam:UpdateRole',
			],
			Resource: roles,
			Condition: { StringEquals: { 'iam:PermissionsBoundary': boundary } },
		},
		{
			// IAM does not offer `iam:PermissionsBoundary` on tagging (service authorization reference, read 2026-12-04), so a
			// condition on it would deny the tags CDK puts on every role it creates. Tags cannot widen what a role may do.
			Sid: 'TagRoles',
			Effect: 'Allow',
			Action: ['iam:TagRole', 'iam:UntagRole'],
			Resource: roles,
		},
		{
			Sid: 'ReadRoles',
			Effect: 'Allow',
			Action: [
				'iam:GetRole',
				'iam:GetRolePolicy',
				'iam:ListAttachedRolePolicies',
				'iam:ListRolePolicies',
				'iam:ListRoleTags',
			],
			Resource: roles,
		},
		{
			// Only the AWS managed policies the stacks use may be attached, so a role cannot be given more than they hold.
			Sid: 'AttachTheManagedPoliciesTheStacksUse',
			Effect: 'Allow',
			Action: ['iam:AttachRolePolicy'],
			Resource: roles,
			Condition: { ArnEquals: { 'iam:PolicyARN': attachable }, StringEquals: { 'iam:PermissionsBoundary': boundary } },
		},
		{
			// The boundary cannot be removed or swapped, and the bootstrap's own roles and policies cannot be written, even
			// though `proxyloom-github-*` matches the `proxyloom-*` pattern above. An explicit Deny wins over every Allow.
			Sid: 'KeepTheBoundaryAndTheBootstrapRoles',
			Effect: 'Deny',
			Action: ['iam:DeleteRolePermissionsBoundary'],
			Resource: '*',
		},
		{
			Sid: 'NoWritesOnTheBootstrapRoles',
			Effect: 'Deny',
			NotAction: ['iam:GetRole', 'iam:GetRolePolicy', 'iam:ListAttachedRolePolicies', 'iam:ListRolePolicies'],
			Resource: [
				`arn:aws:iam::${account}:role/${DEPLOY_ROLE_NAME}`,
				`arn:aws:iam::${account}:role/${TEARDOWN_ROLE_NAME}`,
				`arn:aws:iam::${account}:role/cdk-${CDK_QUALIFIER}-*`,
			],
		},
		{
			Sid: 'NoWritesOnThePolicies',
			Effect: 'Deny',
			Action: [
				'iam:CreatePolicy',
				'iam:CreatePolicyVersion',
				'iam:DeletePolicy',
				'iam:DeletePolicyVersion',
				'iam:SetDefaultPolicyVersion',
			],
			Resource: `arn:aws:iam::${account}:policy/*`,
		},
		{
			Sid: 'PassRolesToTheirServices',
			Effect: 'Allow',
			Action: ['iam:PassRole'],
			Resource: roles,
			Condition: {
				StringEquals: { 'iam:PassedToService': ['events.amazonaws.com', 'lambda.amazonaws.com'] },
			},
		},
		{
			Sid: 'ServiceLinkedRoles',
			Effect: 'Allow',
			Action: ['iam:CreateServiceLinkedRole'],
			Resource: `arn:aws:iam::${account}:role/aws-service-role/*`,
			Condition: { StringEquals: { 'iam:AWSServiceName': ['rds.amazonaws.com'] } },
		},
		{
			// Lambda authorizes the event source mapping calls against `*` (CloudFormation reads and deletes a mapping by its
			// id), so they cannot be scoped by ARN; a call that names a function must name one of proxyloom's.
			Sid: 'EventSourceMappings',
			Effect: 'Allow',
			Action: [
				'lambda:CreateEventSourceMapping',
				'lambda:DeleteEventSourceMapping',
				'lambda:GetEventSourceMapping',
				'lambda:UpdateEventSourceMapping',
			],
			Resource: '*',
			Condition: { ArnLikeIfExists: { 'lambda:FunctionArn': arn('lambda', account, 'function:proxyloom-*') } },
		},
		{
			Sid: 'Functions',
			Effect: 'Allow',
			Action: [
				'lambda:AddPermission',
				'lambda:CreateFunction',
				'lambda:CreateFunctionUrlConfig',
				'lambda:DeleteFunction',
				'lambda:DeleteFunctionConcurrency',
				'lambda:DeleteFunctionEventInvokeConfig',
				'lambda:DeleteFunctionUrlConfig',
				'lambda:GetFunction',
				'lambda:GetFunctionConcurrency',
				'lambda:GetFunctionConfiguration',
				'lambda:GetFunctionEventInvokeConfig',
				'lambda:GetFunctionUrlConfig',
				'lambda:GetPolicy',
				// CloudFormation invokes the function of a Lambda-backed custom resource (the default security group restrictor).
				'lambda:InvokeFunction',
				'lambda:ListTags',
				'lambda:PutFunctionConcurrency',
				'lambda:PutFunctionEventInvokeConfig',
				'lambda:RemovePermission',
				'lambda:TagResource',
				'lambda:UntagResource',
				'lambda:UpdateFunctionCode',
				'lambda:UpdateFunctionConfiguration',
				'lambda:PublishVersion',
				'lambda:PutFunctionRecursionConfig',
				'lambda:PutRuntimeManagementConfig',
				'lambda:UpdateFunctionEventInvokeConfig',
				'lambda:UpdateFunctionUrlConfig',
			],
			Resource: [arn('lambda', account, 'function:proxyloom-*'), arn('lambda', account, 'event-source-mapping:*')],
		},
		{
			Sid: 'Messaging',
			Effect: 'Allow',
			Action: [
				'events:CreateEventBus',
				'events:DeleteEventBus',
				'events:DeleteRule',
				'events:DescribeEventBus',
				'events:DescribeRule',
				'events:ListTargetsByRule',
				'events:ListTagsForResource',
				'events:PutRule',
				'events:PutTargets',
				'events:RemoveTargets',
				'events:TagResource',
				'events:UntagResource',
				'sqs:CreateQueue',
				'sqs:DeleteQueue',
				'sqs:GetQueueAttributes',
				'sqs:GetQueueUrl',
				'sqs:ListQueueTags',
				'sqs:SetQueueAttributes',
				'sqs:TagQueue',
				'sqs:UntagQueue',
			],
			Resource: [
				arn('events', account, 'event-bus/proxyloom-*'),
				arn('events', account, 'rule/proxyloom-*/*'),
				arn('sqs', account, 'proxyloom-*'),
			],
		},
		{
			// The queue-depth alarms of the accuracy evaluation (ADR 0013).
			Sid: 'Alarms',
			Effect: 'Allow',
			Action: [
				'cloudwatch:DeleteAlarms',
				'cloudwatch:DescribeAlarms',
				'cloudwatch:ListTagsForResource',
				'cloudwatch:PutMetricAlarm',
				'cloudwatch:TagResource',
				'cloudwatch:UntagResource',
			],
			Resource: [arn('cloudwatch', account, 'alarm:proxyloom-*')],
		},
		{
			Sid: 'LogGroups',
			Effect: 'Allow',
			Action: [
				'logs:CreateLogGroup',
				'logs:DescribeLogGroups',
				'logs:DeleteLogGroup',
				'logs:DeleteRetentionPolicy',
				'logs:ListTagsForResource',
				'logs:PutRetentionPolicy',
				'logs:TagResource',
				'logs:UntagResource',
			],
			Resource: [
				arn('logs', account, 'log-group:/proxyloom/*'),
				arn('logs', account, 'log-group:/aws/lambda/proxyloom-*'),
				arn('logs', account, 'log-group::log-stream:'),
			],
		},
		{
			// CloudFormation resolves `{{resolve:ssm-secure:/proxyloom/database-password}}` with these credentials.
			Sid: 'ReadTheDatabasePassword',
			Effect: 'Allow',
			Action: ['ssm:GetParameter', 'ssm:GetParameters'],
			Resource: arn('ssm', account, 'parameter/proxyloom/*'),
		},
		{
			// Every CDK template has a rule that checks the bootstrap version, and CloudFormation reads it with these
			// credentials. Without it the first stack fails before it creates anything.
			Sid: 'ReadTheBootstrapVersion',
			Effect: 'Allow',
			Action: ['ssm:GetParameters'],
			Resource: arn('ssm', account, `parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`),
		},
		{
			Sid: 'ReadTheAssetBucket',
			Effect: 'Allow',
			Action: ['s3:GetObject'],
			Resource: `arn:aws:s3:::cdk-${CDK_QUALIFIER}-assets-${account}-${REGION}/*`,
		},
	];
	return [
		{ name: 'proxyloom-cdk-execution-infrastructure', document: { Version: '2012-10-17', Statement: first } },
		{ name: 'proxyloom-cdk-execution-services', document: { Version: '2012-10-17', Statement: second } },
		{
			// Its own managed policy because the name deny alone is about 3,000 characters and the two above are full.
			name: 'proxyloom-cdk-execution-isolation',
			document: { Version: '2012-10-17', Statement: [regionLock(), ...denyTheOtherProject()] },
		},
	];
}

/**
 * The permissions boundary of every role the stacks create. A role can never hold more than this, whatever policy
 * a stack writes on it: no IAM write at all (so no new role, user or policy and no change to any bootstrap role) beyond
 * passing, and no service the stacks do not use. It is created by the bootstrap, never by a stack, so a stack cannot
 * loosen it (the execution policy denies writes on every policy). Everything of teleward is denied, except publishing
 * an event to a teleward bus: the one bridge, used only when `forwardBusArn` is set (docs/adr/0009).
 */
export function boundaryPolicy(account: string): PolicyDocument {
	assertAccount(account);
	return {
		Version: '2012-10-17',
		Statement: [
			regionLock(),
			...denyTheOtherProject(['events:PutEvents']),
			{
				Sid: 'WhatTheServicesOfTheStacksDo',
				Effect: 'Allow',
				Action: [
					'ec2:*',
					'ecr:*',
					'kms:Decrypt',
					'kms:DescribeKey',
					'kms:GenerateDataKey',
					'lambda:InvokeFunction',
					'logs:*',
					'sqs:*',
					'ssm:GetParameter',
					'ssm:GetParameters',
					'ssm:GetParametersByPath',
					'tag:GetResources',
				],
				Resource: '*',
			},
			{
				// No `Resource: *` for PutEvents: the default bus and any other bus of the account stay out of reach.
				Sid: 'PublishToTheBusOfThisProject',
				Effect: 'Allow',
				Action: ['events:PutEvents'],
				Resource: arn('events', account, 'event-bus/proxyloom-*'),
			},
			{
				// The one bridge to teleward: only the event the contract names, only on teleward's buses. `events:detail-type`
				// is multi-valued (one per entry of a PutEvents call), so ForAllValues refuses a call that carries any other type.
				// It also matches when EventBridge supplies no type (a rule's target role delivering to another bus); the bus
				// ARN alone decides then.
				Sid: 'PublishTheUpsertedEventToTheTelewardBus',
				Effect: 'Allow',
				Action: ['events:PutEvents'],
				Resource: arn('events', account, `event-bus/${OTHER_PROJECT}-*`),
				Condition: { 'ForAllValues:StringEquals': { 'events:detail-type': [PROVIDER_UPSERTED_TYPE] } },
			},
			{
				Sid: 'TheRawPayloadBuckets',
				Effect: 'Allow',
				Action: ['s3:*'],
				Resource: ['arn:aws:s3:::proxyloom-*', 'arn:aws:s3:::proxyloom-*/*'],
			},
			{
				Sid: 'PassTheRolesOfTheStacks',
				Effect: 'Allow',
				Action: ['iam:GetRole', 'iam:PassRole'],
				Resource: `arn:aws:iam::${account}:role/proxyloom-*`,
			},
			{
				Sid: 'NeverTheBootstrapRoles',
				Effect: 'Deny',
				Action: ['iam:PassRole', 'sts:AssumeRole'],
				Resource: [
					`arn:aws:iam::${account}:role/${DEPLOY_ROLE_NAME}`,
					`arn:aws:iam::${account}:role/${TEARDOWN_ROLE_NAME}`,
					`arn:aws:iam::${account}:role/cdk-${CDK_QUALIFIER}-*`,
				],
			},
		],
	};
}

export interface Plan {
	account: string;
	provider: { url: string; audience: string; arn: string };
	roles: { name: string; trust: TrustDocument; policy: PolicyDocument; subject: string }[];
	/** Customer managed policies for `cdk bootstrap --cloudformation-execution-policies` (their ARNs are in the runbook). */
	executionPolicies: { name: string; arn: string; document: PolicyDocument }[];
	/** The permissions boundary the execution policy requires on every role the stacks create. */
	boundary: { name: string; arn: string; document: PolicyDocument };
}

/** Everything the bootstrap would create. The teardown role is optional: it exists only for the scheduled teardown. */
export function buildPlan(account: string, options: { teardownRole: boolean }): Plan {
	const roles: Plan['roles'] = [
		{
			name: DEPLOY_ROLE_NAME,
			subject: DEPLOY_SUBJECT,
			trust: trustPolicy(account, DEPLOY_SUBJECT, DEPLOY_WORKFLOW),
			policy: deployPolicy(account),
		},
	];
	if (options.teardownRole) {
		roles.push({
			name: TEARDOWN_ROLE_NAME,
			subject: TEARDOWN_SUBJECT,
			trust: trustPolicy(account, TEARDOWN_SUBJECT, TEARDOWN_WORKFLOW),
			policy: teardownPolicy(account),
		});
	}
	return {
		account,
		provider: { url: `https://${OIDC_HOST}`, audience: 'sts.amazonaws.com', arn: providerArn(account) },
		roles,
		boundary: { name: BOUNDARY_POLICY_NAME, arn: boundaryArn(account), document: boundaryPolicy(account) },
		executionPolicies: executionPolicies(account).map(({ name, document }) => ({
			name,
			arn: `arn:aws:iam::${account}:policy/${name}`,
			document,
		})),
	};
}
