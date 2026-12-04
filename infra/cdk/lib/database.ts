import { Annotations, Duration, RemovalPolicy, SecretValue } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';

export const DATABASE_NAME = 'proxyloom';
export const DATABASE_USER = 'proxyloom';

export interface DatabaseProps {
	vpc: ec2.IVpc;
	/** SSM SecureString holding the master password. CloudFormation cannot create a SecureString, so the owner does (runbook). */
	passwordParameterName: string;
	/** `proxyloom-<stage>-db`: the execution policy and the teardown role scope to the `proxyloom-` prefix. */
	instanceIdentifier: string;
	/** The only sources of port 5432: the VPC Lambda functions. */
	allowFrom: ec2.ISecurityGroup[];
}

/**
 * RDS PostgreSQL 18.7 on `db.t4g.micro`, single-AZ, 20 GiB gp3 (the minimum). Deletion protection is off and the
 * deletion policy is Delete: the one snapshot comes from `scripts/aws-teardown.ts`, which names it, waits for it and only
 * then deletes the stack (a second, CloudFormation-made final snapshot would be untracked and billed). Deleting the
 * stack by hand takes no snapshot. The password is an `ssm-secure` dynamic reference, so there is no Secrets Manager secret.
 *
 * Not reachable from the internet: `PubliclyAccessible` is false, the instance lives in the isolated subnets (no route
 * to an internet gateway), and its security group admits 5432 only from the groups in `allowFrom`. TLS is forced by
 * the engine default (`rds.force_ssl`).
 */
export class Database extends Construct {
	readonly instance: rds.DatabaseInstance;
	readonly securityGroup: ec2.SecurityGroup;

	constructor(scope: Construct, id: string, props: DatabaseProps) {
		super(scope, id);
		this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
			vpc: props.vpc,
			description: 'proxyloom PostgreSQL: 5432 from the VPC Lambda functions only',
			allowAllOutbound: false,
		});
		for (const source of props.allowFrom) {
			this.securityGroup.addIngressRule(source, ec2.Port.tcp(5432), 'PostgreSQL from the Lambda functions');
		}
		this.instance = new rds.DatabaseInstance(this, 'Instance', {
			engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.of('18.7', '18') }),
			instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
			vpc: props.vpc,
			vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
			publiclyAccessible: false,
			securityGroups: [this.securityGroup],
			multiAz: false,
			allocatedStorage: 20,
			storageType: rds.StorageType.GP3,
			storageEncrypted: true,
			databaseName: DATABASE_NAME,
			instanceIdentifier: props.instanceIdentifier,
			credentials: rds.Credentials.fromPassword(DATABASE_USER, SecretValue.ssmSecure(props.passwordParameterName)),
			deletionProtection: false,
			removalPolicy: RemovalPolicy.DESTROY,
			deleteAutomatedBackups: true,
			// No point-in-time recovery for a demo that lives hours; the teardown snapshot is the backup.
			backupRetention: Duration.days(0),
			autoMinorVersionUpgrade: false,
			enablePerformanceInsights: false,
			cloudwatchLogsExports: [],
		});
		const notes = Annotations.of(this);
		notes.acknowledgeWarning(
			'CloudFormation-Validate::E9006',
			'The bundled CloudFormation schema of aws-cdk-lib 2.278 lists PostgreSQL up to 18.6; RDS in eu-north-1 offers 18.7 (owner decision 2026-11-28). The runbook pre-flight checks it with describe-db-engine-versions.',
		);
	}
}
