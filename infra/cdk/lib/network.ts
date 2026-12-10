import { Tags } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

/** Where the Lambda functions that need the database run, and the groups that let them reach it and AWS (ADR 0009). */
export interface FunctionNetwork {
	vpc: ec2.IVpc;
	vpcSubnets: ec2.SubnetSelection;
	securityGroups: ec2.ISecurityGroup[];
}

/**
 * Two isolated subnets (the database needs two zones) and nothing else: no internet gateway, no NAT gateway, no public
 * address. An isolated subnet has no route to the internet at all, which is why the database cannot be reached from
 * outside. The two Lambda functions that use the database (the normalizer and the migration step) run in one of the
 * subnets and reach AWS through two interface endpoints in that same subnet, one availability zone each (ADR 0009):
 * SSM for the database password and EventBridge for `PutEvents`. The accuracy evaluator, which also runs there, reads
 * its ground-truth files and writes its result through an S3 gateway endpoint, which costs nothing (ADR 0013). The
 * ingest function does not touch the database and runs outside any VPC, so it needs none of them.
 */
export class Network extends Construct {
	readonly vpc: ec2.Vpc;
	/** The one subnet the functions and the two interface endpoints share, so the endpoints bill for one zone. */
	readonly functionSubnet: ec2.ISubnet;
	readonly functionSecurityGroup: ec2.SecurityGroup;
	/** The group of the one function that also reaches S3 (the accuracy evaluator); the other functions do not get the S3 rule. */
	readonly s3FunctionSecurityGroup: ec2.SecurityGroup;
	/** Its policy is set by the stack once the raw bucket exists (`restrictS3EndpointTo`). */
	readonly s3Endpoint: ec2.GatewayVpcEndpoint;

	constructor(scope: Construct, id: string) {
		super(scope, id);
		this.vpc = new ec2.Vpc(this, 'Vpc', {
			maxAzs: 2,
			natGateways: 0,
			subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
			restrictDefaultSecurityGroup: true,
		});
		Tags.of(this.vpc).add('Name', 'proxyloom');
		const [functionSubnet] = this.vpc.isolatedSubnets;
		if (!functionSubnet) throw new Error('The VPC has no isolated subnet');
		this.functionSubnet = functionSubnet;

		this.functionSecurityGroup = new ec2.SecurityGroup(this, 'FunctionSecurityGroup', {
			vpc: this.vpc,
			description: 'proxyloom VPC Lambda functions: outbound to the database and the two endpoints only',
			allowAllOutbound: false,
		});
		this.s3FunctionSecurityGroup = new ec2.SecurityGroup(this, 'S3FunctionSecurityGroup', {
			vpc: this.vpc,
			description:
				'proxyloom VPC Lambda function that reads and writes S3: the database, the two endpoints and the S3 gateway endpoint only',
			allowAllOutbound: false,
		});
		const endpointSecurityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
			vpc: this.vpc,
			description: 'proxyloom interface endpoints: 443 from the VPC Lambda functions',
			allowAllOutbound: false,
		});
		for (const group of [this.functionSecurityGroup, this.s3FunctionSecurityGroup]) {
			endpointSecurityGroup.addIngressRule(group, ec2.Port.tcp(443), 'Lambda to the endpoints');
			group.addEgressRule(endpointSecurityGroup, ec2.Port.tcp(443), 'the two endpoints');
		}
		for (const [name, service] of [
			['Ssm', ec2.InterfaceVpcEndpointAwsService.SSM],
			['Events', ec2.InterfaceVpcEndpointAwsService.EVENTBRIDGE],
		] as const) {
			this.vpc.addInterfaceEndpoint(`${name}Endpoint`, {
				service,
				subnets: { subnets: [this.functionSubnet] },
				securityGroups: [endpointSecurityGroup],
				privateDnsEnabled: true,
			});
		}
		this.s3Endpoint = this.vpc.addGatewayEndpoint('S3Endpoint', {
			service: ec2.GatewayVpcEndpointAwsService.S3,
			subnets: [{ subnets: [this.functionSubnet] }],
		});
		// The S3 gateway endpoint answers from public S3 addresses, so the evaluator's group must let 443 out to them. The managed
		// prefix list that names those addresses has an id per region that no template can look up without a custom
		// resource, so the rule is `0.0.0.0/0` on 443. It reaches nothing else: the subnet has no route to the internet
		// (the stack has no `AWS::EC2::Route`, which the synth test pins), only the endpoints answer.
		this.s3FunctionSecurityGroup.addEgressRule(
			ec2.Peer.anyIpv4(),
			ec2.Port.tcp(443),
			'S3 through the gateway endpoint',
		);
	}

	/** Passed to the accuracy evaluator: the database, the endpoints and S3. */
	get s3FunctionNetwork(): FunctionNetwork {
		return { ...this.functionNetwork, securityGroups: [this.s3FunctionSecurityGroup] };
	}

	/** Passed to a `lambda.Function` that reads the database. */
	get functionNetwork(): FunctionNetwork {
		return {
			vpc: this.vpc,
			vpcSubnets: { subnets: [this.functionSubnet] },
			securityGroups: [this.functionSecurityGroup],
		};
	}
}
