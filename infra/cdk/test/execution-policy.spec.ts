import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { executionPolicies } from '../../../scripts/aws-oidc-policy.ts';
import { buildApp } from '../lib/proxyloom-app.ts';

// The one permitted deploy must not be the test of the execution policy. CloudFormation acts with that
// policy, so every resource type the stacks declare needs the actions that create, change and delete it. The table
// below is the list of what CloudFormation calls per type (service authorization reference); a type missing from it
// fails the test, so a new resource cannot reach a deploy without someone naming its actions.
const ACTIONS: Record<string, string[]> = {
	'AWS::EC2::VPC': [
		'ec2:CreateVpc',
		'ec2:DeleteVpc',
		'ec2:ModifyVpcAttribute',
		'ec2:DescribeVpcs',
		'ec2:DescribeVpcAttribute',
		'ec2:CreateTags',
	],
	'AWS::EC2::Subnet': [
		'ec2:CreateSubnet',
		'ec2:DeleteSubnet',
		'ec2:ModifySubnetAttribute',
		'ec2:DescribeSubnets',
		'ec2:DescribeAvailabilityZones',
	],
	'AWS::EC2::RouteTable': ['ec2:CreateRouteTable', 'ec2:DeleteRouteTable', 'ec2:DescribeRouteTables'],
	'AWS::EC2::SubnetRouteTableAssociation': ['ec2:AssociateRouteTable', 'ec2:DisassociateRouteTable'],
	'AWS::EC2::SecurityGroup': [
		'ec2:CreateSecurityGroup',
		'ec2:DeleteSecurityGroup',
		'ec2:DescribeSecurityGroups',
		'ec2:AuthorizeSecurityGroupEgress',
		'ec2:RevokeSecurityGroupEgress',
	],
	'AWS::EC2::SecurityGroupIngress': [
		'ec2:AuthorizeSecurityGroupIngress',
		'ec2:RevokeSecurityGroupIngress',
		'ec2:DescribeSecurityGroupRules',
	],
	'AWS::EC2::SecurityGroupEgress': ['ec2:AuthorizeSecurityGroupEgress', 'ec2:RevokeSecurityGroupEgress'],
	'AWS::EC2::VPCEndpoint': [
		'ec2:CreateVpcEndpoint',
		'ec2:DeleteVpcEndpoints',
		'ec2:ModifyVpcEndpoint',
		'ec2:DescribeVpcEndpoints',
		'ec2:DescribeVpcEndpointServices',
		'ec2:DescribePrefixLists',
	],
	'AWS::ECR::Repository': [
		'ecr:CreateRepository',
		'ecr:DeleteRepository',
		'ecr:BatchDeleteImage',
		'ecr:ListImages',
		'ecr:DescribeRepositories',
		'ecr:PutLifecyclePolicy',
		'ecr:PutImageTagMutability',
		'ecr:PutImageScanningConfiguration',
		'ecr:TagResource',
	],
	'AWS::Events::EventBus': [
		'events:CreateEventBus',
		'events:DeleteEventBus',
		'events:DescribeEventBus',
		'events:TagResource',
	],
	'AWS::Events::Rule': [
		'events:PutRule',
		'events:DeleteRule',
		'events:DescribeRule',
		'events:PutTargets',
		'events:RemoveTargets',
		'events:TagResource',
	],
	'AWS::IAM::Role': [
		'iam:CreateRole',
		'iam:DeleteRole',
		'iam:GetRole',
		'iam:TagRole',
		'iam:UpdateAssumeRolePolicy',
		'iam:AttachRolePolicy',
		'iam:DetachRolePolicy',
		'iam:PutRolePermissionsBoundary',
		'iam:ListAttachedRolePolicies',
	],
	'AWS::IAM::Policy': ['iam:PutRolePolicy', 'iam:DeleteRolePolicy', 'iam:GetRolePolicy'],
	'AWS::Lambda::Function': [
		'lambda:CreateFunction',
		'lambda:DeleteFunction',
		'lambda:GetFunction',
		'lambda:UpdateFunctionCode',
		'lambda:UpdateFunctionConfiguration',
		'lambda:PutFunctionConcurrency',
		'lambda:DeleteFunctionConcurrency',
		'lambda:GetFunctionConcurrency',
		'lambda:TagResource',
		'lambda:ListTags',
		'iam:PassRole',
		'ec2:DescribeSubnets',
		'ec2:DescribeSecurityGroups',
		'ec2:DescribeVpcs',
	],
	'AWS::Lambda::Permission': ['lambda:AddPermission', 'lambda:RemovePermission'],
	'AWS::CloudWatch::Alarm': [
		'cloudwatch:PutMetricAlarm',
		'cloudwatch:DeleteAlarms',
		'cloudwatch:DescribeAlarms',
		'cloudwatch:TagResource',
		'cloudwatch:ListTagsForResource',
	],
	'AWS::Lambda::EventInvokeConfig': [
		'lambda:PutFunctionEventInvokeConfig',
		'lambda:UpdateFunctionEventInvokeConfig',
		'lambda:DeleteFunctionEventInvokeConfig',
		'lambda:GetFunctionEventInvokeConfig',
	],
	'AWS::Lambda::EventSourceMapping': [
		'lambda:CreateEventSourceMapping',
		'lambda:UpdateEventSourceMapping',
		'lambda:DeleteEventSourceMapping',
		'lambda:GetEventSourceMapping',
	],
	'AWS::Logs::LogGroup': [
		'logs:CreateLogGroup',
		'logs:DeleteLogGroup',
		'logs:PutRetentionPolicy',
		'logs:DeleteRetentionPolicy',
		'logs:DescribeLogGroups',
		'logs:TagResource',
	],
	'AWS::RDS::DBInstance': [
		'rds:CreateDBInstance',
		'rds:DeleteDBInstance',
		'rds:ModifyDBInstance',
		'rds:DescribeDBInstances',
		'rds:AddTagsToResource',
		'kms:CreateGrant',
		'kms:DescribeKey',
		'ec2:DescribeAccountAttributes',
	],
	'AWS::RDS::DBSubnetGroup': [
		'rds:CreateDBSubnetGroup',
		'rds:DeleteDBSubnetGroup',
		'rds:ModifyDBSubnetGroup',
		'rds:DescribeDBSubnetGroups',
		'rds:AddTagsToResource',
	],
	'AWS::SQS::Queue': [
		'sqs:CreateQueue',
		'sqs:DeleteQueue',
		'sqs:GetQueueAttributes',
		'sqs:SetQueueAttributes',
		'sqs:GetQueueUrl',
		'sqs:TagQueue',
	],
	'AWS::SQS::QueuePolicy': ['sqs:SetQueueAttributes', 'sqs:GetQueueAttributes'],
	'AWS::S3::Bucket': [
		's3:CreateBucket',
		's3:DeleteBucket',
		's3:PutBucketTagging',
		's3:PutEncryptionConfiguration',
		's3:PutBucketPublicAccessBlock',
		's3:PutLifecycleConfiguration',
		's3:GetLifecycleConfiguration',
	],
	'AWS::S3::BucketPolicy': ['s3:PutBucketPolicy', 's3:GetBucketPolicy', 's3:DeleteBucketPolicy'],
	'AWS::Lambda::Url': [
		'lambda:CreateFunctionUrlConfig',
		'lambda:UpdateFunctionUrlConfig',
		'lambda:DeleteFunctionUrlConfig',
		'lambda:GetFunctionUrlConfig',
	],
	// Lambda-backed custom resources: CloudFormation invokes the function it names.
	'Custom::S3AutoDeleteObjects': ['lambda:InvokeFunction'],
	'Custom::VpcRestrictDefaultSG': ['lambda:InvokeFunction'],
};

function synthesizedTypes(): Map<string, Set<string>> {
	const app = buildApp({ imageTag: '0123456789abcdef0123456789abcdef01234567' });
	const types = new Map<string, Set<string>>();
	for (const stack of app.node.children.filter((child) => 'templateOptions' in child)) {
		const template = Template.fromStack(stack as never).toJSON() as { Resources: Record<string, { Type: string }> };
		for (const resource of Object.values(template.Resources))
			types.set(resource.Type, (types.get(resource.Type) ?? new Set()).add(stack.node.id));
	}
	return types;
}

describe('the CDK execution policy against the synthesized templates', () => {
	const granted = new Set(
		executionPolicies('111111111111')
			.flatMap((policy) => policy.document.Statement)
			.filter((statement) => statement.Effect === 'Allow')
			.flatMap((statement) => statement.Action ?? []),
	);
	const types = synthesizedTypes();

	it('has a table entry for every resource type the stacks declare, so a new type cannot slip in unchecked', () => {
		const unknown = [...types.keys()].filter((type) => !(type in ACTIONS) && type !== 'AWS::CDK::Metadata');
		expect(unknown).toEqual([]);
	});

	it('grants every action CloudFormation needs for those types', () => {
		const missing = [...types.keys()].flatMap((type) =>
			(ACTIONS[type] ?? []).filter((action) => !granted.has(action)).map((action) => `${type}: ${action}`),
		);
		expect(missing).toEqual([]);
	});

	it('has no table entry that no template uses (a stale row hides what a type really needs)', () => {
		expect(Object.keys(ACTIONS).filter((type) => !types.has(type))).toEqual([]);
	});
});
