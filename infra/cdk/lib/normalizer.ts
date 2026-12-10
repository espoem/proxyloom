import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type * as ecr from 'aws-cdk-lib/aws-ecr';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { RECORD_INGESTED_TYPES } from '../../../scripts/proxyloom-names.ts';
import type { FunctionNetwork } from './network.ts';

/** The CloudEvent types of the pipeline (packages/contracts). The bus matches on `detail-type`, which carries the type. */
/** The `Source` the ingest service puts on the events it emits (apps/ingest/proxyloom_ingest/main.py). */
export const INGEST_EVENT_SOURCE = 'cz.espoem.proxyloom.ingest';

export interface NormalizerProps {
	prefix: string;
	repository: ecr.IRepository;
	imageTag: string;
	network: FunctionNetwork;
	bus: events.IEventBus;
	/** Without a password: the function reads it from `passwordParameterName` when it starts. */
	databaseUrl: string;
	passwordParameterName: string;
}

const FUNCTION_TIMEOUT = Duration.seconds(60);
/** The RDS CA bundle baked into the image (apps/normalizer/Dockerfile): the connection is verified, not just encrypted. */
export const RDS_CA_BUNDLE = '/opt/rds-global-bundle.pem';

/**
 * ingest events: EventBridge rule, then SQS with a dead-letter queue, then the normalizer Lambda, which upserts into
 * PostgreSQL and publishes `provider.upserted` through its outbox. The mapping reports batch item failures, so one
 * poison message is retried alone and then parked in the DLQ. The same image also serves the migration function: the
 * database has no route from the deploy runner, so the migrations run inside the VPC (invoked by deploy.yml).
 */
export class Normalizer extends Construct {
	readonly queue: sqs.Queue;
	readonly deadLetterQueue: sqs.Queue;
	readonly handler: lambda.DockerImageFunction;
	readonly migrate: lambda.DockerImageFunction;
	readonly logGroup: logs.LogGroup;

	constructor(scope: Construct, id: string, props: NormalizerProps) {
		super(scope, id);
		const stack = Stack.of(this);
		this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
			queueName: `${props.prefix}-ingested-dlq`,
			retentionPeriod: Duration.days(14),
			enforceSSL: true,
		});
		this.queue = new sqs.Queue(this, 'Queue', {
			queueName: `${props.prefix}-ingested`,
			// Longer than six function timeouts, as the Lambda SQS integration requires for retries.
			visibilityTimeout: Duration.seconds(FUNCTION_TIMEOUT.toSeconds() * 6),
			enforceSSL: true,
			deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: 3 },
		});
		const environment = {
			DATABASE_URL: props.databaseUrl,
			DATABASE_PASSWORD_PARAMETER: props.passwordParameterName,
			EVENT_BUS_NAME: props.bus.eventBusName,
		};
		const password = stack.formatArn({
			service: 'ssm',
			resource: 'parameter',
			resourceName: props.passwordParameterName.slice(1),
		});
		this.logGroup = new logs.LogGroup(this, 'Logs', {
			logGroupName: `/proxyloom/${stack.stackName}/normalizer`,
			retention: logs.RetentionDays.ONE_DAY,
			removalPolicy: RemovalPolicy.DESTROY,
		});
		this.handler = new lambda.DockerImageFunction(this, 'Function', {
			functionName: `${props.prefix}-normalizer`,
			code: lambda.DockerImageCode.fromEcr(props.repository, { tagOrDigest: props.imageTag }),
			timeout: FUNCTION_TIMEOUT,
			memorySize: 512,
			environment,
			...props.network,
			logGroup: this.logGroup,
		});
		this.migrate = new lambda.DockerImageFunction(this, 'MigrateFunction', {
			functionName: `${props.prefix}-migrate`,
			code: lambda.DockerImageCode.fromEcr(props.repository, {
				tagOrDigest: props.imageTag,
				cmd: ['proxyloom_normalizer.migrate.lambda_handler'],
			}),
			timeout: Duration.minutes(5),
			memorySize: 512,
			environment: { DATABASE_URL: props.databaseUrl, DATABASE_PASSWORD_PARAMETER: props.passwordParameterName },
			...props.network,
			logGroup: new logs.LogGroup(this, 'MigrateLogs', {
				logGroupName: `/proxyloom/${stack.stackName}/migrate`,
				retention: logs.RetentionDays.ONE_DAY,
				removalPolicy: RemovalPolicy.DESTROY,
			}),
		});
		for (const fn of [this.handler, this.migrate]) {
			fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [password] }));
		}
		props.bus.grantPutEventsTo(this.handler);
		this.handler.addEventSource(
			new SqsEventSource(this.queue, {
				batchSize: 10,
				reportBatchItemFailures: true,
				// Two invocations at most: a burst of batches must not open dozens of connections to a db.t4g.micro without
				// a pooler (SQS minimum is 2).
				maxConcurrency: 2,
				maxBatchingWindow: Duration.seconds(5),
			}),
		);
		new events.Rule(this, 'IngestedRule', {
			eventBus: props.bus,
			ruleName: `${props.prefix}-ingested-to-queue`,
			// Only the record events the ingest service emits: the normalizer's own `provider.upserted` events must not loop
			// back, and the `crawl.finished` notice belongs to the accuracy evaluation (it has its own source, and this
			// rule names the two record types as well, so a later event from ingest cannot reach the queue by accident).
			eventPattern: { source: [INGEST_EVENT_SOURCE], detailType: [...RECORD_INGESTED_TYPES] },
			targets: [new targets.SqsQueue(this.queue)],
		});
	}
}
