import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { AccuracyEvaluation, GROUND_TRUTH_PREFIX } from './accuracy-evaluation.ts';
import { Database, DATABASE_NAME, DATABASE_USER } from './database.ts';
import { IngestApi } from './ingest-api.ts';
import { Network } from './network.ts';
import { PROVIDER_UPSERTED_TYPE, SMOKE_NAME_PREFIX } from '../../../scripts/proxyloom-names.ts';
import { Normalizer, RDS_CA_BUNDLE } from './normalizer.ts';
import { repositoryName } from './registry-stack.ts';

/** The SSM SecureStrings the owner creates before the first deploy (docs/runbooks/production.md). */
export const SECRET_PARAMETERS = {
	databasePassword: '/proxyloom/database-password',
	ingestToken: '/proxyloom/ingest-token',
} as const;

export interface ProxyloomStackProps extends StackProps {
	/** Names the stack's resources (`proxyloom-<stage>-ingest`), so two stages can live side by side. */
	stage: string;
	/** The commit SHA the images were pushed under. */
	imageTag: string;
	/** Memory of the accuracy evaluator in MB (the `evaluatorMemoryMb` context). */
	evaluatorMemoryMb: number;
	/**
	 * A teleward event bus (`arn:aws:events:eu-north-1:<account>:event-bus/teleward-<stage>`) that receives a copy of every
	 * `provider.upserted` event. Unset: nothing is forwarded, and each repository deploys on its own (ADR 0009).
	 */
	forwardBusArn?: string;
}

/**
 * The deployed proxyloom pipeline: ingest-api behind a Function URL, the raw payload bucket, the bus, the queue and the
 * normalizer, and PostgreSQL 18.7 of its own. Everything is destroyable: no retained resource but the RDS snapshot the
 * teardown takes (docs/adr/0009).
 */
export class ProxyloomStack extends Stack {
	constructor(scope: Construct, id: string, props: ProxyloomStackProps) {
		super(scope, id, props);
		const prefix = `proxyloom-${props.stage}`;
		const repository = (name: 'ingest' | 'normalizer') =>
			ecr.Repository.fromRepositoryName(this, `Repository-${name}`, repositoryName(name));
		const network = new Network(this, 'Network');
		const bus = new events.EventBus(this, 'Bus', { eventBusName: prefix });

		const rawBucket = new s3.Bucket(this, 'RawBucket', {
			bucketName: `${prefix}-raw-${this.account}`,
			encryption: s3.BucketEncryption.S3_MANAGED,
			blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
			enforceSSL: true,
			removalPolicy: RemovalPolicy.DESTROY,
			// The teardown needs a bucket it can delete: CloudFormation cannot remove a bucket that still holds objects.
			autoDeleteObjects: true,
			lifecycleRules: [
				{ prefix: 'raw/', expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(1) },
				// The staged official files are only needed until the evaluator has read them. `accuracy/` results stay.
				{
					prefix: GROUND_TRUTH_PREFIX,
					expiration: Duration.days(1),
					abortIncompleteMultipartUploadAfter: Duration.days(1),
				},
			],
		});

		// The only S3 the VPC functions can reach through the gateway endpoint is this bucket (the endpoint's default policy
		// allows every bucket). Only the evaluator uses it; the role's own statements narrow it further.
		network.s3Endpoint.addToPolicy(
			new iam.PolicyStatement({
				principals: [new iam.AnyPrincipal()],
				actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListBucket'],
				resources: [rawBucket.bucketArn, rawBucket.arnForObjects('*')],
			}),
		);

		const database = new Database(this, 'Database', {
			vpc: network.vpc,
			passwordParameterName: SECRET_PARAMETERS.databasePassword,
			instanceIdentifier: `${prefix}-db`,
			allowFrom: [network.functionSecurityGroup, network.s3FunctionSecurityGroup],
		});
		// The Lambda group has no open outbound rule, so the way to the database is a rule of its own.
		for (const group of [network.functionSecurityGroup, network.s3FunctionSecurityGroup]) {
			group.addEgressRule(database.securityGroup, ec2.Port.tcp(5432), 'PostgreSQL');
		}

		const ingest = new IngestApi(this, 'IngestApi', {
			prefix,
			repository: repository('ingest'),
			imageTag: props.imageTag,
			rawBucket,
			bus,
			tokenParameterName: SECRET_PARAMETERS.ingestToken,
		});
		// No password: the functions read it from SSM. `verify-full` checks the chain against the RDS CA and the host name.
		const normalizerDatabaseUrl = `postgresql://${DATABASE_USER}@${database.instance.dbInstanceEndpointAddress}:${database.instance.dbInstanceEndpointPort}/${DATABASE_NAME}?sslmode=verify-full&sslrootcert=${RDS_CA_BUNDLE}`;
		const normalizerRepository = repository('normalizer');
		const normalizer = new Normalizer(this, 'Normalizer', {
			prefix,
			repository: normalizerRepository,
			imageTag: props.imageTag,
			network: network.functionNetwork,
			bus,
			databaseUrl: normalizerDatabaseUrl,
			passwordParameterName: SECRET_PARAMETERS.databasePassword,
		});

		// The accuracy evaluation of each crawl: crawl.finished -> delay queue -> staging function -> evaluator (ADR 0013).
		// It reads the image of the normalizer repository, which carries the evaluator too.
		const accuracy = new AccuracyEvaluation(this, 'AccuracyEvaluation', {
			prefix,
			repository: normalizerRepository,
			imageTag: props.imageTag,
			memoryMb: props.evaluatorMemoryMb,
			network: network.s3FunctionNetwork,
			bus,
			rawBucket,
			databaseUrl: normalizerDatabaseUrl,
			passwordParameterName: SECRET_PARAMETERS.databasePassword,
		});

		// A copy of every provider.upserted lands here, so the smoke can see the normalizer's result without a consumer.
		const probe = new sqs.Queue(this, 'UpsertedProbeQueue', {
			queueName: `${prefix}-upserted-probe`,
			retentionPeriod: Duration.days(1),
			enforceSSL: true,
		});
		new events.Rule(this, 'UpsertedRule', {
			eventBus: bus,
			ruleName: `${prefix}-upserted`,
			eventPattern: { detailType: [PROVIDER_UPSERTED_TYPE] },
			targets: [new targets.SqsQueue(probe, { message: events.RuleTargetInput.fromEventPath('$.detail') })],
		});
		if (props.forwardBusArn) {
			// The bridge is a rule of its own, so the probe keeps every event while teleward gets none of the synthetic ones:
			// the deploy smoke posts a provider whose name starts with SMOKE_NAME_PREFIX (scripts/aws-smoke-core.ts).
			new events.Rule(this, 'ForwardRule', {
				eventBus: bus,
				ruleName: `${prefix}-upserted-forward`,
				eventPattern: {
					detailType: [PROVIDER_UPSERTED_TYPE],
					detail: { data: { provider: { name: [{ 'anything-but': { prefix: SMOKE_NAME_PREFIX } }] } } },
				},
				targets: [new targets.EventBus(events.EventBus.fromEventBusArn(this, 'ForwardBus', props.forwardBusArn))],
			});
		}

		for (const [name, value] of Object.entries({
			IngestUrl: ingest.url.url,
			RawBucketName: rawBucket.bucketName,
			EventBusName: bus.eventBusName,
			DatabaseInstanceIdentifier: database.instance.instanceIdentifier,
			MigrateFunctionName: normalizer.migrate.functionName,
			UpsertedProbeQueueUrl: probe.queueUrl,
			DeadLetterQueueUrl: normalizer.deadLetterQueue.queueUrl,
			NormalizerLogGroup: normalizer.logGroup.logGroupName,
			CrawlFinishedQueueUrl: accuracy.queue.queueUrl,
			CrawlFinishedDeadLetterQueueUrl: accuracy.deadLetterQueue.queueUrl,
			AccuracyStageFunctionName: accuracy.stage.functionName,
			AccuracyEvalFunctionName: accuracy.evaluator.functionName,
		})) {
			new CfnOutput(this, name, { value });
		}
	}
}
