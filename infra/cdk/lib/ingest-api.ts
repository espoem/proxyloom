import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type * as ecr from 'aws-cdk-lib/aws-ecr';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

/**
 * Ceiling on concurrent executions of the public Function URL (reserved, so it is also carved out of the account's
 * 1,000-slot pool: 5 of the unreserved 400 here, shared with teleward's functions). Without it, anyone who finds the
 * URL could occupy the pool and throttle teleward, and every unauthenticated request is billed. Past the ceiling
 * Lambda answers 429 and the Actor's sink retries with backoff (docs/adr/0009).
 */
export const INGEST_RESERVED_CONCURRENCY = 5;

export interface IngestApiProps {
	prefix: string;
	repository: ecr.IRepository;
	imageTag: string;
	rawBucket: s3.IBucket;
	bus: events.IEventBus;
	/** The SSM SecureString that holds the shared ingest token; the owner creates it (runbook). */
	tokenParameterName: string;
}

/**
 * ingest-api: the FastAPI service as a container-image Lambda behind the Lambda Web Adapter, reached through a Function
 * URL (ADR 0009). The URL costs nothing, an HTTP API would cost 1 USD per million requests, and the Actor sends a bearer
 * token that the service itself checks, so there is no authorizer for an API to add. The function runs outside any VPC:
 * it needs S3, EventBridge and SSM, all public endpoints, and no database.
 */
export class IngestApi extends Construct {
	readonly handler: lambda.DockerImageFunction;
	readonly url: lambda.FunctionUrl;

	constructor(scope: Construct, id: string, props: IngestApiProps) {
		super(scope, id);
		this.handler = new lambda.DockerImageFunction(this, 'Function', {
			functionName: `${props.prefix}-ingest`,
			code: lambda.DockerImageCode.fromEcr(props.repository, { tagOrDigest: props.imageTag }),
			timeout: Duration.seconds(30),
			memorySize: 512,
			reservedConcurrentExecutions: INGEST_RESERVED_CONCURRENCY,
			environment: {
				S3_BUCKET: props.rawBucket.bucketName,
				EVENT_BUS_NAME: props.bus.eventBusName,
				SSM_PARAMETER_NAME: props.tokenParameterName,
				// One hop: the Function URL front end appends the caller's address to X-Forwarded-For, and everything before
				// it is client-controlled. The service takes the 1st entry from the right (ADR 0005).
				TRUSTED_PROXY_HOPS: '1',
			},
			logGroup: new logs.LogGroup(this, 'Logs', {
				logGroupName: `/proxyloom/${Stack.of(this).stackName}/ingest`,
				retention: logs.RetentionDays.ONE_DAY,
				removalPolicy: RemovalPolicy.DESTROY,
			}),
		});
		props.rawBucket.grantPut(this.handler, 'raw/*');
		props.bus.grantPutEventsTo(this.handler);
		this.handler.addToRolePolicy(
			new iam.PolicyStatement({
				actions: ['ssm:GetParameter'],
				resources: [
					Stack.of(this).formatArn({
						service: 'ssm',
						resource: 'parameter',
						resourceName: props.tokenParameterName.slice(1),
					}),
				],
			}),
		);
		this.url = this.handler.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
	}
}
