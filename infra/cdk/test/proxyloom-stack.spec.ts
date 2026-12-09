import { readFileSync } from 'node:fs';
import { Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
	BOUNDARY_POLICY_NAME as IAM_BOUNDARY,
	CDK_QUALIFIER as IAM_QUALIFIER,
	TOOLKIT_STACK_NAME as IAM_TOOLKIT,
} from '../../../scripts/aws-oidc-policy.ts';
import { smokeBatch, StackOutputs } from '../../../scripts/aws-smoke-core.ts';
import { SMOKE_NAME_PREFIX } from '../../../scripts/proxyloom-names.ts';
import { BOUNDARY_POLICY_NAME, buildApp, CDK_QUALIFIER, TOOLKIT_STACK_NAME } from '../lib/proxyloom-app.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const FORWARD = 'arn:aws:events:eu-north-1:111111111111:event-bus/teleward-demo';

function synth(context: Record<string, unknown> = {}) {
	// No asset bundling and no lookups: synthesis never calls AWS.
	const app = buildApp({ imageTag: SHA, ...context }, { now: new Date('2026-12-04T10:00:00Z') });
	const stack = app.node.findChild('proxyloom-demo') as Stack;
	const registry = app.node.findChild('proxyloom-demo-registry') as Stack;
	return { app, template: Template.fromStack(stack), registryTemplate: Template.fromStack(registry) };
}

const values = (resources: Record<string, unknown>) =>
	Object.values(resources) as { Type: string; Properties: Record<string, any>; DeletionPolicy?: string }[];

describe('network: isolated subnets only', () => {
	const { template } = synth();

	it('has no internet gateway, no NAT gateway and no Elastic IP, and exactly two interface endpoints in one subnet', () => {
		for (const type of ['AWS::EC2::InternetGateway', 'AWS::EC2::NatGateway', 'AWS::EC2::EIP', 'AWS::EC2::Route'])
			template.resourceCountIs(type, 0);
		template.resourceCountIs('AWS::EC2::VPCEndpoint', 2);
		const endpoints = values(template.findResources('AWS::EC2::VPCEndpoint'));
		const names = endpoints.map((e) => JSON.stringify(e.Properties['ServiceName']));
		expect(names.some((n) => n.includes('.ssm'))).toBe(true);
		expect(names.some((n) => n.includes('.events'))).toBe(true);
		for (const endpoint of endpoints) {
			expect(endpoint.Properties['VpcEndpointType']).toBe('Interface');
			expect(endpoint.Properties['SubnetIds']).toHaveLength(1);
		}
	});

	it('has two subnets that hand out no public address', () => {
		const subnets = values(template.findResources('AWS::EC2::Subnet'));
		expect(subnets).toHaveLength(2);
		for (const subnet of subnets) expect(subnet.Properties['MapPublicIpOnLaunch']).toBe(false);
	});

	it('opens no security group rule to the internet', () => {
		expect(JSON.stringify(template.toJSON())).not.toContain('0.0.0.0/0');
		expect(JSON.stringify(template.toJSON())).not.toContain('::/0');
	});
});

describe('database', () => {
	const { template } = synth();

	it('is the single-AZ db.t4g.micro PostgreSQL 18.7 of this project, private and encrypted', () => {
		template.hasResourceProperties('AWS::RDS::DBInstance', {
			Engine: 'postgres',
			EngineVersion: '18.7',
			DBInstanceClass: 'db.t4g.micro',
			DBInstanceIdentifier: 'proxyloom-demo-db',
			MultiAZ: false,
			PubliclyAccessible: false,
			StorageEncrypted: true,
			DeletionProtection: false,
		});
		template.resourceCountIs('AWS::RDS::DBInstance', 1);
	});

	it('takes its password from an SSM SecureString, never a literal', () => {
		const { Properties } = values(template.findResources('AWS::RDS::DBInstance'))[0]!;
		expect(JSON.stringify(Properties['MasterUserPassword'])).toContain(
			'{{resolve:ssm-secure:/proxyloom/database-password',
		);
		expect(JSON.stringify(template.toJSON())).not.toMatch(/secretsmanager/i);
	});

	it('accepts port 5432 from the Lambda security group alone', () => {
		const ingress = values(template.findResources('AWS::EC2::SecurityGroupIngress')).filter(
			(rule) => rule.Properties['FromPort'] === 5432,
		);
		expect(ingress).toHaveLength(1);
		expect(ingress[0]!.Properties).toHaveProperty('SourceSecurityGroupId');
	});
});

describe('ingest-api', () => {
	const { template } = synth();
	const ingest = () =>
		values(template.findResources('AWS::Lambda::Function')).find(
			(f) => f.Properties['FunctionName'] === 'proxyloom-demo-ingest',
		)!;

	it('is a container image outside any VPC, behind a Function URL that the service authenticates itself', () => {
		expect(ingest().Properties['PackageType']).toBe('Image');
		expect(ingest().Properties).not.toHaveProperty('VpcConfig');
		expect(ingest().Properties['Environment'].Variables['TRUSTED_PROXY_HOPS']).toBe('1');
		template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
		template.resourceCountIs('AWS::ApiGatewayV2::Api', 0);
	});

	it('lets the public invoke the URL: both permissions Lambda now requires for AuthType NONE', () => {
		template.hasResourceProperties('AWS::Lambda::Permission', {
			Action: 'lambda:InvokeFunctionUrl',
			FunctionUrlAuthType: 'NONE',
			Principal: '*',
		});
		template.hasResourceProperties('AWS::Lambda::Permission', {
			Action: 'lambda:InvokeFunction',
			InvokedViaFunctionUrl: true,
			Principal: '*',
		});
	});

	it('has a reserved concurrency, so a flood of anonymous requests cannot take the account pool shared with teleward', () => {
		expect(ingest().Properties['ReservedConcurrentExecutions']).toBe(5);
	});

	it('may write only raw/ in the bucket and read only its token parameter', () => {
		const statements = JSON.stringify(
			Object.entries(template.findResources('AWS::IAM::Policy'))
				.filter(([id]) => id.startsWith('IngestApi'))
				.map(([, p]) => p.Properties['PolicyDocument']),
		);
		expect(statements).toContain('/raw/*');
		expect(statements).toContain('parameter/proxyloom/ingest-token');
		// The ingest function never reaches the database, so its policies hold no password parameter.
		expect(statements).not.toContain('database-password');
		expect(statements).not.toContain('rds');
	});
});

describe('normalizer and the queue', () => {
	const { template } = synth();

	it('retries a message three times, then parks it in the dead-letter queue', () => {
		template.hasResourceProperties('AWS::SQS::Queue', {
			QueueName: 'proxyloom-demo-ingested',
			RedrivePolicy: { maxReceiveCount: 3, deadLetterTargetArn: Match.anyValue() },
		});
		template.hasResourceProperties('AWS::SQS::Queue', { QueueName: 'proxyloom-demo-ingested-dlq' });
	});

	it('consumes with partial batch failures and at most two concurrent batches (one small database)', () => {
		template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
			FunctionResponseTypes: ['ReportBatchItemFailures'],
			BatchSize: 10,
			ScalingConfig: { MaximumConcurrency: 2 },
		});
	});

	it('runs the normalizer and the migration in the VPC with a verified database connection', () => {
		for (const name of ['proxyloom-demo-normalizer', 'proxyloom-demo-migrate']) {
			const fn = values(template.findResources('AWS::Lambda::Function')).find(
				(f) => f.Properties['FunctionName'] === name,
			)!;
			expect(fn.Properties['VpcConfig'].SubnetIds).toHaveLength(1);
			expect(JSON.stringify(fn.Properties['Environment'])).toContain('sslmode=verify-full');
			expect(JSON.stringify(fn.Properties['Environment'])).not.toContain('password=');
		}
	});

	it('routes only what the ingest service emits into the queue, so provider.upserted cannot loop back', () => {
		template.hasResourceProperties('AWS::Events::Rule', {
			Name: 'proxyloom-demo-ingested-to-queue',
			EventPattern: { source: ['cz.espoem.proxyloom.ingest'] },
		});
	});
});

const rulesOf = (template: Template) =>
	values(template.findResources('AWS::Events::Rule')).map((r) => ({
		name: r.Properties['Name'] as string,
		rule: r.Properties,
	}));

describe('the optional forward to teleward', () => {
	it('is absent by default, so the repository deploys alone', () => {
		const rules = rulesOf(synth().template);
		expect(rules.map((r) => r.name)).not.toContain('proxyloom-demo-upserted-forward');
		expect(JSON.stringify(rules)).not.toContain('teleward');
	});

	it('adds a rule with one target on the named bus when asked, and the probe keeps its one target', () => {
		const rules = rulesOf(synth({ forwardBusArn: FORWARD }).template);
		const forward = rules.find((r) => r.name === 'proxyloom-demo-upserted-forward')!;
		expect(forward.rule['Targets']).toHaveLength(1);
		expect(JSON.stringify(forward.rule['Targets'])).toContain(FORWARD);
		expect(rules.find((r) => r.name === 'proxyloom-demo-upserted')!.rule['Targets']).toHaveLength(1);
	});

	it('never forwards the synthetic provider of the deploy smoke', () => {
		const forward = rulesOf(synth({ forwardBusArn: FORWARD }).template).find(
			(r) => r.name === 'proxyloom-demo-upserted-forward',
		)!;
		expect(forward.rule['EventPattern']).toEqual({
			'detail-type': ['cz.espoem.proxyloom.provider.upserted.v1'],
			detail: { data: { provider: { name: [{ 'anything-but': { prefix: SMOKE_NAME_PREFIX } }] } } },
		});
		expect(JSON.parse(smokeBatch(new Date(), 'abcdef012345')).records[0].name.startsWith(SMOKE_NAME_PREFIX)).toBe(true);
	});

	it.each([
		'arn:aws:events:eu-north-1:111111111111:event-bus/default',
		'arn:aws:events:eu-west-1:111111111111:event-bus/teleward-demo',
		'x',
	])('refuses %s', (arn) => expect(() => synth({ forwardBusArn: arn })).toThrow(/./));
});

describe('raw bucket', () => {
	const { template } = synth();

	it('is encrypted, closed to the public, TLS-only and expires its objects', () => {
		template.hasResourceProperties('AWS::S3::Bucket', {
			BucketEncryption: Match.anyValue(),
			PublicAccessBlockConfiguration: {
				BlockPublicAcls: true,
				BlockPublicPolicy: true,
				IgnorePublicAcls: true,
				RestrictPublicBuckets: true,
			},
			LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ ExpirationInDays: 30, Prefix: 'raw/' })]) },
		});
		template.hasResourceProperties('AWS::S3::BucketPolicy', {
			PolicyDocument: {
				Statement: Match.arrayWith([Match.objectLike({ Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]),
			},
		});
	});
});

describe('teardown properties', () => {
	const { template, registryTemplate } = synth();

	it('retains nothing', () => {
		for (const t of [template, registryTemplate])
			expect(values(t.toJSON().Resources).filter((r) => r.DeletionPolicy === 'Retain')).toEqual([]);
	});

	it('names every log group under /proxyloom/ and every resource with the proxyloom- prefix', () => {
		for (const group of values(template.findResources('AWS::Logs::LogGroup')))
			expect(JSON.stringify(group.Properties['LogGroupName'])).toMatch(/^"\/proxyloom\/proxyloom-demo/);
		const names = ['AWS::SQS::Queue', 'AWS::Events::EventBus', 'AWS::Lambda::Function']
			.flatMap((type) => values(template.findResources(type)))
			.map((r) => r.Properties['QueueName'] ?? r.Properties['Name'] ?? r.Properties['FunctionName'])
			.filter((name) => name !== undefined);
		expect(names.length).toBeGreaterThan(5);
		expect(names.filter((name) => !name.startsWith('proxyloom-demo'))).toEqual([]);
	});

	it('tags the stack with the project, the stage and an expiry', () => {
		const { app } = synth({ ttlHours: '2' });
		const stack = app.node.findChild('proxyloom-demo') as Stack;
		const tags = Template.fromStack(stack).toJSON();
		expect(JSON.stringify(tags)).toContain('proxyloom');
		const vpc = values(Template.fromStack(stack).findResources('AWS::EC2::VPC'))[0]!;
		const map = Object.fromEntries(
			(vpc.Properties['Tags'] as { Key: string; Value: string }[]).map((t) => [t.Key, t.Value]),
		);
		expect(map['project']).toBe('proxyloom');
		expect(map['stage']).toBe('demo');
		expect(map['expires-at']).toBe('2026-12-04T12:00:00Z');
	});
});

describe('every role carries the permissions boundary', () => {
	it('on the stack and on the registry stack, custom-resource roles included', () => {
		const { template, registryTemplate } = synth();
		expect(values(template.findResources('AWS::IAM::Role')).length).toBeGreaterThan(0);
		for (const t of [template, registryTemplate]) {
			const roles = values(t.findResources('AWS::IAM::Role'));
			for (const role of roles)
				expect(JSON.stringify(role.Properties['PermissionsBoundary'])).toContain(`policy/${BOUNDARY_POLICY_NAME}`);
		}
	});
});

describe('the registry stack', () => {
	const { registryTemplate } = synth();

	it('holds two immutable, scanned repositories that are emptied on delete', () => {
		registryTemplate.resourceCountIs('AWS::ECR::Repository', 2);
		for (const repo of values(registryTemplate.findResources('AWS::ECR::Repository'))) {
			expect(repo.Properties['ImageTagMutability']).toBe('IMMUTABLE');
			expect(repo.Properties['ImageScanningConfiguration']).toEqual({ ScanOnPush: true });
			expect(repo.Properties['EmptyOnDelete']).toBe(true);
			expect(repo.Properties['RepositoryName']).toMatch(/^proxyloom\/(ingest|normalizer)$/);
		}
	});

	it('is the only stack without an image tag', () => {
		const app = buildApp({}, { now: new Date('2026-12-04T10:00:00Z') });
		expect(app.node.tryFindChild('proxyloom-demo')).toBeUndefined();
		expect(app.node.tryFindChild('proxyloom-demo-registry')).toBeDefined();
	});
});

describe('the contract with the smoke and the scripts', () => {
	it('declares every output the smoke reads, with the shape it parses', () => {
		const names = Object.keys(StackOutputs.shape);
		const { template } = synth();
		const declared = Object.keys(template.toJSON().Outputs);
		expect(declared).toEqual(expect.arrayContaining(names));
		expect(declared).toContain('DatabaseInstanceIdentifier');
	});

	it('agrees with the IAM documents and cdk.json on the qualifier, the toolkit and the boundary', () => {
		expect([CDK_QUALIFIER, TOOLKIT_STACK_NAME, BOUNDARY_POLICY_NAME]).toEqual([
			IAM_QUALIFIER,
			IAM_TOOLKIT,
			IAM_BOUNDARY,
		]);
		const cdk = JSON.parse(readFileSync(new URL('../cdk.json', import.meta.url), 'utf8')) as {
			context: Record<string, unknown>;
		};
		expect(JSON.stringify(cdk.context)).toContain(CDK_QUALIFIER);
		expect((cdk as { toolkitStackName?: string }).toolkitStackName).toBe(TOOLKIT_STACK_NAME);
	});
});

const scrub = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{64}\.(zip|json)/g, 'HASH.$1'));

describe('synth snapshot', () => {
	it('keeps the template of the stack and of the registry stable', () => {
		const { template, registryTemplate } = synth({ forwardBusArn: FORWARD });
		expect(scrub(template.toJSON())).toMatchSnapshot('stack');
		expect(scrub(registryTemplate.toJSON())).toMatchSnapshot('registry');
	});
});
