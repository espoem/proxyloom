import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type * as ecr from 'aws-cdk-lib/aws-ecr';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsDestination } from 'aws-cdk-lib/aws-lambda-destinations';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { CRAWL_EVENT_SOURCE, CRAWL_FINISHED_TYPE } from '../../../scripts/proxyloom-names.ts';
import type { FunctionNetwork } from './network.ts';

/** The S3 prefixes of the raw bucket this construct writes. `raw/` (30-day expiry) is ingest's and is not touched. */
export const GROUND_TRUTH_PREFIX = 'ground-truth/';
export const ACCURACY_RESULT_PREFIX = 'accuracy/';

/**
 * How long a `crawl.finished` message waits before the files are fetched. ingest answers the Actor once the events are on
 * the bus, and the normalizer then needs a few seconds (SQS batching window 5 s, one invocation per batch) to write them
 * to PostgreSQL; the evaluator must not compare a half-written state. Two minutes covers a normal run. A crawl of many
 * thousands of records that the normalizer is still draining is evaluated low, and the event says so through its counts.
 */
export const EVALUATION_DELAY = Duration.minutes(2);
/** Downloading two files with a 30 s timeout and three attempts each, plus writing them to S3. */
const STAGE_TIMEOUT = Duration.minutes(5);
/**
 * 1 GiB is the floor ADR 0007 measured for a real-sized NRPZS file (a 293 MiB peak of the comparison alone, plus the
 * parser, the driver and the runtime). A smaller size passes the fixtures and is killed by a real file.
 */
const EVALUATOR_MEMORY_MB = 1024;
const EVALUATOR_TIMEOUT = Duration.minutes(10);

export interface AccuracyEvaluationProps {
	prefix: string;
	/** The normalizer image: it also carries the accuracy evaluator (`apps/normalizer/Dockerfile.lambda`). */
	repository: ecr.IRepository;
	imageTag: string;
	/** Memory of the evaluator in MB; see EVALUATOR_MEMORY_MB for the floor a real file needs. */
	memoryMb?: number;
	network: FunctionNetwork;
	bus: events.IEventBus;
	rawBucket: s3.IBucket;
	databaseUrl: string;
	passwordParameterName: string;
}

/**
 * The accuracy evaluation after each crawl (ADR 0013). The Actor's last ingest call becomes `crawl.finished.v1` on the
 * bus; a rule puts it on a delay queue; the staging function, outside the VPC, downloads the two official files into the
 * raw bucket and starts the evaluator; the evaluator, inside the VPC next to the database, reads them back through the S3
 * gateway endpoint, compares, writes `accuracy/<crawl id>.json` and publishes `accuracy.evaluated.v1`. Two functions
 * because the database has no route to the internet (no NAT gateway) and the files are only on the internet.
 */
export class AccuracyEvaluation extends Construct {
	readonly queue: sqs.Queue;
	/** Staging messages that failed three receives: raw `crawl.finished` CloudEvents, redrivable to `queue`. */
	readonly deadLetterQueue: sqs.Queue;
	/** Evaluations the asynchronous invocation gave up on: Lambda destination envelopes, NOT redrivable to `queue`. */
	readonly evaluationFailureQueue: sqs.Queue;
	readonly stage: lambda.DockerImageFunction;
	readonly evaluator: lambda.DockerImageFunction;

	constructor(scope: Construct, id: string, props: AccuracyEvaluationProps) {
		super(scope, id);
		const stack = Stack.of(this);
		const image = (cmd: string) =>
			lambda.DockerImageCode.fromEcr(props.repository, { tagOrDigest: props.imageTag, cmd: [cmd] });
		// Under `/proxyloom/<stack>/`: the prefix the teardown sweeps for log groups no template deletes (ADR 0009).
		const logGroup = (logicalId: string, name: string) =>
			new logs.LogGroup(this, logicalId, {
				logGroupName: `/proxyloom/${stack.stackName}/${name}`,
				retention: logs.RetentionDays.ONE_DAY,
				removalPolicy: RemovalPolicy.DESTROY,
			});
		const password = stack.formatArn({
			service: 'ssm',
			resource: 'parameter',
			resourceName: props.passwordParameterName.slice(1),
		});

		// Two queues, because the two kinds of failure carry different bodies: a staging failure is the raw CloudEvent (the
		// queue's own redrive sends it back to the staging function); an evaluator failure is a Lambda destination
		// envelope (`requestPayload`, `responsePayload`, `requestContext`), which the staging function cannot parse. Mixing
		// them would turn a redrive into a second failure. The runbook says what to do with each.
		this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
			queueName: `${props.prefix}-crawl-finished-dlq`,
			retentionPeriod: Duration.days(14),
			enforceSSL: true,
		});
		this.evaluationFailureQueue = new sqs.Queue(this, 'EvaluationFailureQueue', {
			queueName: `${props.prefix}-crawl-evaluation-failed`,
			retentionPeriod: Duration.days(14),
			enforceSSL: true,
		});
		// No notification target: the stack has no topic, and a topic with a subscriber is a cost and an address to keep.
		// The alarm is what `aws cloudwatch describe-alarms --state-value ALARM` and the console show (production runbook).
		for (const [alarmId, queue] of [
			['DeadLetterAlarm', this.deadLetterQueue],
			['EvaluationFailureAlarm', this.evaluationFailureQueue],
		] as const) {
			new cloudwatch.Alarm(this, alarmId, {
				alarmName: `${props.prefix}-${queue === this.deadLetterQueue ? 'crawl-finished-dlq' : 'crawl-evaluation-failed'}-not-empty`,
				metric: queue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: 'Maximum' }),
				threshold: 1,
				evaluationPeriods: 1,
				comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
				treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
			});
		}

		this.evaluator = new lambda.DockerImageFunction(this, 'EvaluatorFunction', {
			functionName: `${props.prefix}-accuracy-eval`,
			code: image('proxyloom_accuracy_eval.handler.evaluate_handler'),
			timeout: EVALUATOR_TIMEOUT,
			memorySize: props.memoryMb ?? EVALUATOR_MEMORY_MB,
			// Started with `InvocationType=Event`: Lambda retries twice, then sends the failed event to the dead-letter queue. The
			// result object and the event id are deterministic per crawl, so a retry overwrites and does not duplicate.
			retryAttempts: 2,
			onFailure: new SqsDestination(this.evaluationFailureQueue),
			environment: {
				DATABASE_URL: props.databaseUrl,
				DATABASE_PASSWORD_PARAMETER: props.passwordParameterName,
				EVENT_BUS_NAME: props.bus.eventBusName,
				RESULT_BUCKET: props.rawBucket.bucketName,
			},
			...props.network,
			logGroup: logGroup('EvaluatorLogs', 'accuracy-eval'),
		});
		this.evaluator.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [password] }));
		// Not `grantRead`: it also grants `s3:List*` on the whole bucket, which would let the evaluator list `raw/`. The
		// list right is limited to the staged prefix, so a missing file answers 404 and not AccessDenied.
		this.evaluator.addToRolePolicy(
			new iam.PolicyStatement({
				actions: ['s3:GetObject'],
				resources: [props.rawBucket.arnForObjects(`${GROUND_TRUTH_PREFIX}*`)],
			}),
		);
		this.evaluator.addToRolePolicy(
			new iam.PolicyStatement({
				actions: ['s3:ListBucket'],
				resources: [props.rawBucket.bucketArn],
				conditions: { StringLike: { 's3:prefix': [`${GROUND_TRUTH_PREFIX}*`] } },
			}),
		);
		props.rawBucket.grantPut(this.evaluator, `${ACCURACY_RESULT_PREFIX}*`);
		props.bus.grantPutEventsTo(this.evaluator);

		this.stage = new lambda.DockerImageFunction(this, 'StageFunction', {
			functionName: `${props.prefix}-accuracy-stage`,
			code: image('proxyloom_accuracy_eval.handler.stage_handler'),
			timeout: STAGE_TIMEOUT,
			memorySize: 512,
			environment: {
				RESULT_BUCKET: props.rawBucket.bucketName,
				EVALUATOR_FUNCTION_NAME: this.evaluator.functionName,
			},
			// Outside the VPC on purpose: it is the one function that reaches the official files on the internet.
			logGroup: logGroup('StageLogs', 'accuracy-stage'),
		});
		props.rawBucket.grantPut(this.stage, `${GROUND_TRUTH_PREFIX}*`);
		this.evaluator.grantInvoke(this.stage);

		this.queue = new sqs.Queue(this, 'Queue', {
			queueName: `${props.prefix}-crawl-finished`,
			deliveryDelay: EVALUATION_DELAY,
			// Longer than six function timeouts, as the Lambda SQS integration requires for retries.
			visibilityTimeout: Duration.seconds(STAGE_TIMEOUT.toSeconds() * 6),
			enforceSSL: true,
			deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: 3 },
		});
		this.stage.addEventSource(new SqsEventSource(this.queue, { batchSize: 1, maxConcurrency: 2 }));
		new events.Rule(this, 'CrawlFinishedRule', {
			eventBus: props.bus,
			ruleName: `${props.prefix}-crawl-finished-to-queue`,
			eventPattern: { source: [CRAWL_EVENT_SOURCE], detailType: [CRAWL_FINISHED_TYPE] },
			// The CloudEvent itself, as the staging function parses it.
			targets: [new targets.SqsQueue(this.queue, { message: events.RuleTargetInput.fromEventPath('$.detail') })],
		});
	}
}
