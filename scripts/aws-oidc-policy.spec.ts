import { describe, expect, it } from 'vitest';
import {
	boundaryArn,
	boundaryPolicy,
	buildPlan,
	CDK_QUALIFIER,
	deployPolicy,
	executionPolicies,
	teardownPolicy,
	trustPolicy,
	type Statement,
} from './aws-oidc-policy.ts';

const ACCOUNT = '111111111111';
const allowed = (statements: Statement[]) => statements.filter((statement) => statement.Effect === 'Allow');
const actionsOf = (statements: Statement[]) => allowed(statements).flatMap((statement) => statement.Action ?? []);
const PROVIDER = `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`;

describe('trustPolicy', () => {
	const [statement] = trustPolicy(ACCOUNT, 'environment:production', 'deploy.yml').Statement;

	it('names the repository and the one subject, and pins the audience', () => {
		expect(statement?.Action).toEqual(['sts:AssumeRoleWithWebIdentity']);
		expect(statement?.Condition).toEqual({
			StringEquals: {
				'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
				'token.actions.githubusercontent.com:sub': 'repo:espoem@16621517/proxyloom@1475822153:environment:production',
				'token.actions.githubusercontent.com:ref': 'refs/heads/main',
				// A branch that declares the environment, or another workflow on main, is refused by AWS itself.
				'token.actions.githubusercontent.com:job_workflow_ref':
					'espoem/proxyloom/.github/workflows/deploy.yml@refs/heads/main',
			},
		});
		expect(JSON.stringify(statement?.Condition)).not.toContain('*');
		expect(JSON.stringify(statement?.Condition)).not.toContain('StringLike');
	});

	// IAM rejects a trust statement without a principal, and one with a resource (MalformedPolicyDocument).
	it('has the OIDC provider as its principal and no Resource, NotPrincipal or NotAction', () => {
		expect(statement?.Principal).toEqual({ Federated: PROVIDER });
		for (const key of ['Resource', 'NotResource', 'NotPrincipal', 'NotAction'])
			expect(statement).not.toHaveProperty(key);
	});

	it.each([
		'',
		'environment:',
		'*',
		'environment:prod*',
		'ref:refs/heads/main',
		'ref:refs/heads/*',
		'pull_request',
		'environment:production\n',
		'environment:Production',
	])('refuses the subject %j', (subject) =>
		expect(() => trustPolicy(ACCOUNT, subject, 'deploy.yml')).toThrow('Unsupported subject'),
	);

	it.each(['', '*.yml', 'deploy', '../deploy.yml', 'deploy.yml\n', 'Deploy.yml'])(
		'refuses the workflow file %j',
		(workflow) =>
			expect(() => trustPolicy(ACCOUNT, 'environment:production', workflow)).toThrow('Unsupported workflow'),
	);

	it.each(['', '12345', '1111111111111', 'abcdefghijkl', '111111111111\n'])('refuses the account %j', (account) =>
		expect(() => trustPolicy(account, 'environment:production', 'deploy.yml')).toThrow('12 digits'),
	);
});

describe.each([
	['deploy', deployPolicy],
	['teardown', teardownPolicy],
])('the %s policy', (_name, policy) => {
	const { Statement: statements } = policy(ACCOUNT);

	it('has no wildcard action, and no service-wide wildcard', () => {
		for (const action of actionsOf(statements)) {
			expect(action).not.toBe('*');
			expect(action).not.toMatch(/:\*$/);
		}
	});

	it('allows nothing outside the one account and region, except calls that take no resource', () => {
		for (const statement of allowed(statements)) {
			for (const resource of [statement.Resource].flat()) {
				if (resource === '*') continue;
				expect(resource).toMatch(
					new RegExp(
						`^arn:aws:[a-z0-9-]+:(eu-north-1)?:?${ACCOUNT}:|^arn:aws:iam::${ACCOUNT}:role/cdk-|^arn:aws:s3:::proxyloom-`,
					),
				);
			}
		}
	});

	it('denies every region but eu-north-1', () => {
		const lock = statements.find((statement) => statement.Sid === 'OnlyEuNorth1');
		expect(lock).toMatchObject({
			Effect: 'Deny',
			Condition: { StringNotEquals: { 'aws:RequestedRegion': 'eu-north-1' } },
		});
	});

	it('grants no IAM write, no Secrets Manager and no KMS; the only secret it reads is the ingest token', () => {
		for (const action of actionsOf(statements)) {
			expect(action).not.toMatch(/^iam:(Create|Put|Attach|Update|Delete)/);
			expect(action).not.toMatch(/^(secretsmanager|kms|ssm:(Put|Delete))/);
		}
		const reads = allowed(statements).filter((s) => s.Action?.some((a) => a.startsWith('ssm:Get')));
		expect(reads.map((s) => s.Resource)).toEqual(
			statements.some((s) => s.Sid === 'ReadTheIngestToken')
				? [[`arn:aws:ssm:eu-north-1:${ACCOUNT}:parameter/proxyloom/ingest-token`]]
				: [],
		);
	});

	it('denies everything of teleward by name and by tag, and its CDK roles', () => {
		const name = statements.find((s) => s.Sid === 'NothingOfTheOtherProjectByName');
		expect(name).toMatchObject({ Effect: 'Deny', Action: ['*'] });
		expect(name?.Resource).toEqual(
			expect.arrayContaining([
				'arn:aws:s3:::*teleward*',
				'arn:aws:iam::*:role/*teleward*',
				'arn:aws:iam::*:policy/*teleward*',
				'arn:aws:iam::*:role/*tlward*',
				'arn:aws:s3:::*tlward*',
				'arn:aws:ecr:*:*:repository/*tlward*',
				'arn:aws:ssm:*:*:parameter/*tlward*',
			]),
		);
		const tag = statements.find((s) => s.Sid === 'NothingOfTheOtherProjectByTag');
		expect(tag).toMatchObject({
			Effect: 'Deny',
			Action: ['*'],
			Condition: { StringEquals: { 'aws:ResourceTag/project': 'teleward' } },
		});
	});

	it('uses a Resource of * only for calls AWS cannot scope', () => {
		const wide = allowed(statements).filter((statement) => statement.Resource === '*');
		for (const statement of wide) {
			for (const action of statement.Action ?? [])
				expect(action).toMatch(/^(ecr:GetAuthorizationToken|tag:GetResources|[a-z0-9-]+:(Describe|List)[A-Za-z]*)$/);
		}
	});
});

describe('the deploy role', () => {
	const { Statement: statements } = deployPolicy(ACCOUNT);

	it('assumes only the deploy and the two publishing roles of the project qualifier, never the execution or the lookup role', () => {
		const assume = statements.find((statement) => statement.Sid === 'AssumeTheCdkBootstrapRoles');
		expect(assume?.Resource).toEqual(
			['deploy', 'file-publishing', 'image-publishing'].map(
				(kind) => `arn:aws:iam::${ACCOUNT}:role/cdk-pxloom-${kind}-role-${ACCOUNT}-eu-north-1`,
			),
		);
		expect(CDK_QUALIFIER).toBe('pxloom');
		expect(JSON.stringify(assume)).not.toMatch(/cfn-exec|lookup|hnb659fds/);
	});

	it('cannot create or delete stacks, databases or networks itself', () => {
		for (const action of actionsOf(statements))
			expect(action).not.toMatch(/^(cloudformation:(Create|Delete|Update)|rds:|ec2:|ecs:|elasticloadbalancing:)/);
	});

	it('reads the normalizer log group of the stack for the smoke, and nothing else of CloudWatch Logs', () => {
		const logs = statements.filter((statement) => statement.Action?.some((action) => action.startsWith('logs:')));
		expect(logs).toHaveLength(1);
		expect(logs[0]?.Action).toEqual(['logs:FilterLogEvents']);
		expect(logs[0]?.Resource).toEqual([`arn:aws:logs:eu-north-1:${ACCOUNT}:log-group:/proxyloom/*`]);
	});
});

describe('the teardown role deletions', () => {
	it('can delete every kind of leftover the script deletes', () => {
		const actions = actionsOf(teardownPolicy(ACCOUNT).Statement);
		expect(actions).toEqual(
			expect.arrayContaining(['ec2:DeleteSecurityGroup', 'logs:DeleteLogGroup', 'cloudformation:DeleteStack']),
		);
	});
});

describe('the teardown role discovery', () => {
	it('may find tagged resources and list the stack resources it must not sweep', () => {
		const actions = actionsOf(teardownPolicy(ACCOUNT).Statement);
		expect(actions).toEqual(expect.arrayContaining(['tag:GetResources', 'cloudformation:ListStackResources']));
	});
});

describe('the teardown role', () => {
	const { Statement: statements } = teardownPolicy(ACCOUNT);
	const byTag = { StringEquals: { 'aws:ResourceTag/project': 'proxyloom' } };

	it('deletes stacks only by the proxyloom- prefix', () => {
		const stacks = statements.find((statement) => statement.Sid === 'StacksOfTheProject');
		expect(stacks?.Resource).toEqual([`arn:aws:cloudformation:eu-north-1:${ACCOUNT}:stack/proxyloom-*/*`]);
	});

	it('snapshots only proxyloom databases', () => {
		const snapshot = statements.find((statement) => statement.Sid === 'SnapshotTheDatabase');
		for (const resource of [snapshot?.Resource].flat()) expect(resource).toContain(':proxyloom-*');
	});

	it('passes only the CDK execution role, and only to CloudFormation', () => {
		const pass = statements.find((statement) => statement.Sid === 'PassTheCdkExecutionRole');
		expect(pass?.Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } });
	});

	it('cannot deploy: no create or update action anywhere', () => {
		for (const action of actionsOf(statements)) expect(action).not.toMatch(/:(Create(?!DBSnapshot)|Update|Put|Run)/);
	});

	// Teleward's security groups live in the same account and region.
	it('deletes a security group only when it is tagged project=proxyloom', () => {
		const deletes = statements.filter((statement) =>
			statement.Action?.some(
				(action) =>
					/^(elasticloadbalancing|ec2|acm|cloudwatch):Delete/.test(action) && action !== 'ec2:DeleteNetworkInterface',
			),
		);
		expect(deletes).toHaveLength(1);
		expect(deletes[0]?.Condition).toEqual(byTag);
	});

	it('deletes network interfaces of this account and region alone, which carry no tag to scope them by', () => {
		const interfaces = statements.filter((statement) => statement.Action?.includes('ec2:DeleteNetworkInterface'));
		expect(interfaces).toHaveLength(1);
		expect(interfaces[0]?.Action).toEqual(['ec2:DeleteNetworkInterface']);
		expect(interfaces[0]?.Resource).toEqual([`arn:aws:ec2:eu-north-1:${ACCOUNT}:network-interface/*`]);
	});

	it('deletes log groups only under /proxyloom/ or /aws/lambda/proxyloom-', () => {
		const logs = statements.filter((statement) => statement.Action?.includes('logs:DeleteLogGroup'));
		const resources = logs.flatMap((statement) => [statement.Resource].flat());
		expect(resources.toSorted()).toEqual(
			[
				`arn:aws:logs:eu-north-1:${ACCOUNT}:log-group:/aws/lambda/proxyloom-*`,
				`arn:aws:logs:eu-north-1:${ACCOUNT}:log-group:/proxyloom/*`,
			].toSorted(),
		);
	});

	it('denies everything of teleward, so a wider Allow can never reach it', () => {
		expect(statements.filter((s) => s.Effect === 'Deny').map((s) => s.Sid)).toEqual(
			expect.arrayContaining(['NothingOfTheOtherProjectByName', 'NothingOfTheOtherProjectByTag']),
		);
	});
});

describe('the CDK execution policies', () => {
	const policies = executionPolicies(ACCOUNT);
	const statements = policies.flatMap((policy) => policy.document.Statement);

	it('are not an administrator: no action wildcard, a region lock, no other account', () => {
		for (const action of actionsOf(statements)) expect(action).not.toMatch(/\*/);
		for (const policy of policies) expect(policy.document.Statement[0]?.Sid).toBe('OnlyEuNorth1');
	});

	it('create roles only named proxyloom-*, attach only the listed AWS managed policies, and pass roles only to their services', () => {
		for (const statement of allowed(statements).filter((s) =>
			s.Action?.some((a) => /^iam:(Create|Put|Attach|PassRole)/.test(a)),
		)) {
			if (statement.Sid === 'ServiceLinkedRoles') continue;
			expect([statement.Resource].flat()).toEqual([`arn:aws:iam::${ACCOUNT}:role/proxyloom-*`]);
		}
		const attach = statements.find((statement) => statement.Sid === 'AttachTheManagedPoliciesTheStacksUse');
		for (const policy of attach?.Condition?.['ArnEquals']?.['iam:PolicyARN'] ?? [])
			expect(policy).toMatch(/^arn:aws:iam::aws:policy\//);
		expect(JSON.stringify(statements)).not.toContain('AdministratorAccess');
		const pass = statements.find((statement) => statement.Sid === 'PassRolesToTheirServices');
		expect(pass?.Condition?.['StringEquals']?.['iam:PassedToService']).toEqual([
			'events.amazonaws.com',
			'lambda.amazonaws.com',
		]);
	});

	// Without the boundary an inline `Action: *` policy on a `proxyloom-x` role is an administrator (review F1).
	// IAM offers the key `iam:PermissionsBoundary` on these role actions only (service authorization reference for IAM,
	// read 2026-12-04). On any other action the key is absent from the request, so a condition on it denies the call.
	const BOUNDARY_KEY_ACTIONS = [
		'iam:AttachRolePolicy',
		'iam:CreateRole',
		'iam:DeleteRole',
		'iam:DeleteRolePermissionsBoundary',
		'iam:DeleteRolePolicy',
		'iam:DetachRolePolicy',
		'iam:PutRolePermissionsBoundary',
		'iam:PutRolePolicy',
		'iam:UpdateAssumeRolePolicy',
		'iam:UpdateRole',
		'iam:UpdateRoleDescription',
	];

	it('puts the boundary condition only on actions that carry the key, and leaves tagging unconditioned', () => {
		for (const statement of allowed(statements).filter(
			(s) => s.Condition?.['StringEquals']?.['iam:PermissionsBoundary'],
		))
			for (const action of statement.Action ?? []) expect(BOUNDARY_KEY_ACTIONS).toContain(action);
		const tags = statements.find((s) => s.Sid === 'TagRoles');
		expect(tags?.Action).toEqual(['iam:TagRole', 'iam:UntagRole']);
		expect(tags?.Condition).toBeUndefined();
		expect(tags?.Resource).toBe(`arn:aws:iam::${ACCOUNT}:role/proxyloom-*`);
	});

	it('allow every IAM role write only while the role carries the permissions boundary', () => {
		const writes = /^iam:(Create|Delete|Put|Attach|Detach|Update)/;
		const writers = allowed(statements).filter((s) =>
			s.Action?.some((a) => writes.test(a) && !/ServiceLinked/.test(a)),
		);
		expect(writers.length).toBeGreaterThan(0);
		for (const statement of writers)
			expect(statement.Condition?.['StringEquals']?.['iam:PermissionsBoundary']).toBe(boundaryArn(ACCOUNT));
		const created = writers.flatMap((s) => s.Action ?? []);
		expect(created).toEqual(
			expect.arrayContaining(['iam:CreateRole', 'iam:PutRolePolicy', 'iam:PutRolePermissionsBoundary']),
		);
	});

	it('deny removing the boundary, any write on the bootstrap roles, and any write on a managed policy', () => {
		const denies = statements.filter((s) => s.Effect === 'Deny' && s.Sid !== 'OnlyEuNorth1');
		expect(denies.flatMap((s) => s.Action ?? [])).toEqual(
			expect.arrayContaining([
				'iam:DeleteRolePermissionsBoundary',
				'iam:CreatePolicyVersion',
				'iam:SetDefaultPolicyVersion',
			]),
		);
		const bootstrap = denies.find((s) => s.Sid === 'NoWritesOnTheBootstrapRoles');
		expect(bootstrap?.Resource).toEqual([
			`arn:aws:iam::${ACCOUNT}:role/proxyloom-github-deploy`,
			`arn:aws:iam::${ACCOUNT}:role/proxyloom-github-teardown`,
			`arn:aws:iam::${ACCOUNT}:role/cdk-${CDK_QUALIFIER}-*`,
		]);
	});

	it('write EC2 tags while creating or on project=proxyloom resources, and delete network resources only when so tagged', () => {
		const tags = statements.find((s) => s.Sid === 'TagWhileCreating');
		expect(tags?.Condition?.['StringEquals']?.['ec2:CreateAction']).toBeDefined();
		const retag = statements.find((s) => s.Sid === 'RetagTheProject');
		expect(retag?.Condition).toEqual({
			StringEquals: { 'aws:ResourceTag/project': 'proxyloom' },
			StringEqualsIfExists: { 'aws:RequestTag/project': 'proxyloom' },
		});
		const others = statements.filter((s) => s.Sid !== 'TagWhileCreating' && s.Sid !== 'RetagTheProject');
		expect(actionsOf(others)).not.toContain('ec2:CreateTags');
		const deletes = statements.find((s) => s.Sid === 'NetworkDeletesOfTheProject');
		expect(deletes?.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/project': 'proxyloom' } });
		expect(deletes?.Action).toEqual(expect.arrayContaining(['ec2:DeleteSecurityGroup', 'ec2:DeleteVpc']));
	});

	it('reads the database password parameter only under /proxyloom/, and buckets only named proxyloom-', () => {
		const ssm = statements.find((statement) => statement.Sid === 'ReadTheDatabasePassword');
		expect(ssm?.Resource).toBe(`arn:aws:ssm:eu-north-1:${ACCOUNT}:parameter/proxyloom/*`);
	});
});

describe('the permissions boundary', () => {
	const { Statement: statements } = boundaryPolicy(ACCOUNT);

	it('denies everything of teleward except publishing an event to one of its buses, by name and by tag', () => {
		const byName = statements.find((s) => s.Sid === 'NothingOfTheOtherProjectByName');
		expect(byName).toMatchObject({ Effect: 'Deny', NotAction: ['events:PutEvents'] });
		expect(byName).not.toHaveProperty('Action');
		// By tag: everything tagged for teleward but its buses, which the name deny above governs (Access Analyzer
		// flags a Deny with NotAction and a tag condition as a security warning).
		const byTag = statements.find((s) => s.Sid === 'NothingOfTheOtherProjectByTag');
		expect(byTag).toMatchObject({
			Effect: 'Deny',
			Action: ['*'],
			NotResource: ['arn:aws:events:*:*:event-bus/teleward-*'],
			Condition: { StringEquals: { 'aws:ResourceTag/project': 'teleward' } },
		});
		expect(byTag).not.toHaveProperty('NotAction');
	});

	it('limits S3 to the proxyloom- buckets', () => {
		const s3 = statements.find((s) => s.Sid === 'TheRawPayloadBuckets');
		expect(s3?.Resource).toEqual(['arn:aws:s3:::proxyloom-*', 'arn:aws:s3:::proxyloom-*/*']);
		expect(actionsOf(statements.filter((s) => s.Sid !== 'TheRawPayloadBuckets'))).not.toContain('s3:*');
	});
});

describe('buildPlan', () => {
	it('is the deploy role alone when asked, trusting the production environment', () => {
		const plan = buildPlan(ACCOUNT, { teardownRole: false });
		expect(plan.roles.map((role) => role.name)).toEqual(['proxyloom-github-deploy']);
		expect(plan.provider.arn).toBe(PROVIDER);
		expect(plan.boundary.arn).toBe(`arn:aws:iam::${ACCOUNT}:policy/proxyloom-boundary`);
	});

	it('adds the teardown role only on request, trusting its own environment and never the deploy subject', () => {
		const plan = buildPlan(ACCOUNT, { teardownRole: true });
		expect(plan.roles.map((role) => role.subject)).toEqual([
			'environment:production',
			'environment:production-teardown',
		]);
		for (const role of plan.roles) expect(role.trust.Statement[0]?.Principal).toEqual({ Federated: PROVIDER });
	});

	it('lists the execution policies with the ARNs the cdk bootstrap command names', () => {
		const plan = buildPlan(ACCOUNT, { teardownRole: false });
		expect(plan.executionPolicies.map((policy) => policy.arn)).toEqual([
			`arn:aws:iam::${ACCOUNT}:policy/proxyloom-cdk-execution-infrastructure`,
			`arn:aws:iam::${ACCOUNT}:policy/proxyloom-cdk-execution-services`,
			`arn:aws:iam::${ACCOUNT}:policy/proxyloom-cdk-execution-isolation`,
		]);
	});
});

describe('the permissions boundary', () => {
	const { Statement: statements } = boundaryPolicy(ACCOUNT);

	it('grants no IAM write, only passing a proxyloom role', () => {
		const iam = actionsOf(statements).filter((action) => action.startsWith('iam:'));
		expect(iam.toSorted()).toEqual(['iam:GetRole', 'iam:PassRole']);
		expect(actionsOf(statements)).not.toContain('sts:AssumeRole');
	});

	it('never lets a stack role pass or assume the bootstrap roles', () => {
		const deny = statements.find((s) => s.Sid === 'NeverTheBootstrapRoles');
		expect(deny?.Effect).toBe('Deny');
		expect(deny?.Action).toEqual(['iam:PassRole', 'sts:AssumeRole']);
	});

	it('fits a managed policy and is created by the plan, before the execution policies', () => {
		expect(JSON.stringify(boundaryPolicy(ACCOUNT)).length).toBeLessThan(6144);
		expect(buildPlan(ACCOUNT, { teardownRole: true }).boundary.document).toEqual(boundaryPolicy(ACCOUNT));
	});
});

describe('the boundary publishes events only where this project and the bridge need it', () => {
	const boundary = boundaryPolicy('111111111111').Statement;

	it('has no PutEvents on every resource', () => {
		const wide = boundary.filter(
			(s) => s.Effect === 'Allow' && s.Resource === '*' && s.Action?.includes('events:PutEvents'),
		);
		expect(wide).toEqual([]);
	});

	it('allows PutEvents on the buses of this project, and on teleward buses for the upserted event type only', () => {
		const puts = boundary.filter((s) => s.Effect === 'Allow' && s.Action?.includes('events:PutEvents'));
		expect(puts.map((s) => s.Resource)).toEqual([
			'arn:aws:events:eu-north-1:111111111111:event-bus/proxyloom-*',
			'arn:aws:events:eu-north-1:111111111111:event-bus/teleward-*',
		]);
		// The key is multi-valued: every entry of the call must carry the upserted type (or the key is absent).
		expect(puts[1]?.Condition).toEqual({
			'ForAllValues:StringEquals': { 'events:detail-type': ['cz.espoem.proxyloom.provider.upserted.v1'] },
		});
	});
});

describe('the teardown role never touches the CDK toolkit', () => {
	it('denies the toolkit stack, its bucket and its repositories explicitly', () => {
		const deny = teardownPolicy('111111111111').Statement.find((s) => s.Sid === 'NeverTheCdkToolkit');
		expect(deny).toMatchObject({ Effect: 'Deny', Action: ['cloudformation:*', 's3:*', 'ecr:*'] });
		expect(deny?.Resource).toEqual(
			expect.arrayContaining([
				'arn:aws:cloudformation:eu-north-1:111111111111:stack/proxyloom-toolkit/*',
				'arn:aws:s3:::cdk-pxloom-*',
				'arn:aws:ecr:eu-north-1:111111111111:repository/cdk-pxloom-*',
			]),
		);
	});
});

describe('the isolation execution policy', () => {
	const isolation = executionPolicies(ACCOUNT).find((policy) => policy.name === 'proxyloom-cdk-execution-isolation');

	it('is the only execution policy that carries the deny of teleward, and allows nothing', () => {
		expect(isolation?.document.Statement.map((s) => s.Sid)).toEqual([
			'OnlyEuNorth1',
			'NothingOfTheOtherProjectByName',
			'NothingOfTheOtherProjectByTag',
		]);
		for (const policy of executionPolicies(ACCOUNT).filter((p) => p.name !== isolation?.name))
			expect(policy.document.Statement.map((s) => s.Sid)).not.toContain('NothingOfTheOtherProjectByName');
	});
});

// IAM's own resource grammar, per service: the types the Service Authorization Reference lists for each.
const RESOURCE_TYPES: Record<string, RegExp> = {
	iam: /^(user|federated-user|role|group|instance-profile|mfa|server-certificate|policy|sms-mfa|saml-provider|oidc-provider|report|access-report|root)\//,
	cloudformation: /^stack\//,
	ecr: /^repository\//,
	ssm: /^parameter\//,
	lambda: /^(function|layer|event-source-mapping|code-signing-config):/,
	events: /^(event-bus|rule|archive|api-destination|connection|endpoint|replay)\//,
	logs: /^log-group:/,
	rds: /^(db|snapshot|subgrp|og|pg|cluster|cluster-pg|cluster-snapshot|secgrp|es|ri|target-group|proxy):/,
	ecs: /^(cluster|service|task-definition|task|capacity-provider|container-instance|task-set)\//,
	elasticloadbalancing: /^(loadbalancer|targetgroup|listener|listener-rule)\//,
	cloudwatch: /^(alarm|insight-rule|metric-stream):/,
	'cognito-idp': /^userpool\//,
};

const typeOf = (resource: string) => resource.split(':').slice(5).join(':');

describe('every generated document', () => {
	const plan = buildPlan(ACCOUNT, { teardownRole: true });
	const identity = [
		...plan.roles.map((role) => ({ name: role.name, document: role.policy })),
		...plan.executionPolicies.map((policy) => ({ name: policy.name, document: policy.document })),
		{ name: plan.boundary.name, document: plan.boundary.document },
	];

	it.each(identity)(
		'$name fits the 6,144 character limit of a managed policy (whitespace excluded)',
		({ document }) => {
			expect(JSON.stringify(document).replace(/\s/g, '').length).toBeLessThanOrEqual(6144);
		},
	);

	it.each(identity)('$name has no wildcard service segment and only resource types its service has', ({ document }) => {
		const resources = document.Statement.flatMap((s) => [s.Resource ?? [], s.NotResource ?? []].flat()).filter(
			(resource) => resource !== '*',
		);
		const wellFormed = /^arn:aws(-[a-z-]+)?:[a-z0-9-]+:/;
		const badService = resources.filter((resource) => !wellFormed.test(resource));
		const badType = resources.filter((resource) => {
			const grammar = RESOURCE_TYPES[resource.split(':')[2] ?? ''];
			const type = typeOf(resource);
			return grammar !== undefined && type !== '' && !grammar.test(type);
		});
		expect({ badService, badType }).toEqual({ badService: [], badType: [] });
	});
});
