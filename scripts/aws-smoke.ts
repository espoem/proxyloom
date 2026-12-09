// Post-deploy smoke of a proxyloom stack (.github/workflows/deploy.yml, docs/runbooks/production.md).
//
//   node scripts/aws-smoke.ts migrate --stack proxyloom-demo   runs the migration function and prints the versions applied
//   node scripts/aws-smoke.ts ingest  --stack proxyloom-demo   posts a fixture batch to the ingest URL, then finds the
//                                                              raw payload in S3 and the `provider.upserted` event
//
// Uses the credentials of the environment (the deploy role). The ingest token is read from SSM, masked for the
// workflow log and sent only in the Authorization header: it is never printed.
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import * as z from 'zod/mini';
import { APP_STACK_NAME } from './proxyloom-names.ts';
import { IngestAnswer, StackOutputs, isUpsertedEventOf, runIdOf, smokeBatch } from './aws-smoke-core.ts';

const REGION = 'eu-north-1';
const TOKEN_PARAMETER = '/proxyloom/ingest-token';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function stackOutputs(stack: string): Promise<StackOutputs> {
	const { Stacks } = await new CloudFormationClient({ region: REGION }).send(
		new DescribeStacksCommand({ StackName: stack }),
	);
	const raw = Object.fromEntries(
		(Stacks?.[0]?.Outputs ?? []).flatMap((o) => (o.OutputKey ? [[o.OutputKey, o.OutputValue]] : [])),
	);
	const parsed = z.safeParse(StackOutputs, raw);
	if (!parsed.success)
		throw new Error(`The stack outputs are not what the smoke needs:\n${z.prettifyError(parsed.error)}`);
	return parsed.data;
}

/** Polls until `check` returns a value, or fails at the deadline: a queue read straight after a write may be empty. */
async function poll<T>(what: string, seconds: number, check: () => Promise<T | undefined>): Promise<T> {
	const stop = Date.now() + seconds * 1000;
	for (;;) {
		const value = await check();
		if (value !== undefined) return value;
		if (Date.now() >= stop) throw new Error(`Timed out after ${seconds} s waiting for ${what}`);
		await sleep(3000);
	}
}

async function migrate(stack: string): Promise<void> {
	const outputs = await stackOutputs(stack);
	const lambda = new LambdaClient({ region: REGION });
	const result = await lambda.send(
		new InvokeCommand({ FunctionName: outputs.MigrateFunctionName, Payload: new TextEncoder().encode('{}') }),
	);
	const text = new TextDecoder().decode(result.Payload);
	if (result.FunctionError)
		throw new Error(`The migration function failed (${result.FunctionError}); see its log group`);
	const answer = z.safeParse(z.object({ applied: z.array(z.string()) }), JSON.parse(text));
	if (!answer.success) throw new Error('The migration function answered something unexpected');
	console.log(`migrations applied: ${answer.data.applied.join(', ') || 'none (up to date)'}`);
}

async function explainFailure(outputs: StackOutputs): Promise<void> {
	try {
		const logs = await new CloudWatchLogsClient({ region: REGION }).send(
			new FilterLogEventsCommand({
				logGroupName: outputs.NormalizerLogGroup,
				startTime: Date.now() - 10 * 60_000,
				limit: 20,
			}),
		);
		for (const event of logs.events ?? []) console.error(`normalizer: ${event.message?.slice(0, 300)}`);
	} catch {
		console.error('The normalizer log could not be read.');
	}
}

async function ingest(stack: string): Promise<void> {
	const outputs = await stackOutputs(stack);
	const runId = runIdOf(randomUUID());
	const { Parameter } = await new SSMClient({ region: REGION }).send(
		new GetParameterCommand({ Name: TOKEN_PARAMETER, WithDecryption: true }),
	);
	// A value stored from a file ends in a newline (runbook step 6): the API trims it, so the smoke does too.
	const token = Parameter?.Value?.trim();
	if (!token) throw new Error('The ingest token parameter is empty');
	// Hide the value in the workflow log before anything else can print it.
	console.log(`::add-mask::${token}`);
	const base = outputs.IngestUrl.replace(/\/$/, '');
	const body = smokeBatch(new Date(), runId);
	const post = (authorization?: string) =>
		fetch(`${base}/ingest`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
			body,
			signal: AbortSignal.timeout(30_000),
		});

	const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(30_000) });
	if (!health.ok) throw new Error(`GET /health answered ${health.status}`);
	console.log('ok   GET /health');
	for (const [label, header] of [
		['no token', undefined],
		['a wrong token', 'Bearer not-the-token-0123456789'],
	] as const) {
		const refused = await post(header);
		if (refused.status !== 401) throw new Error(`POST /ingest with ${label} answered ${refused.status}, expected 401`);
	}
	console.log('ok   POST /ingest is refused without the token (401)');

	const accepted = await post(`Bearer ${token}`);
	if (accepted.status !== 202) throw new Error(`POST /ingest answered ${accepted.status}, expected 202`);
	const answer = z.safeParse(IngestAnswer, await accepted.json());
	if (!answer.success) throw new Error('POST /ingest answered 202 with an unexpected body');
	console.log('ok   POST /ingest accepted one record');

	const object = await new S3Client({ region: REGION }).send(
		new GetObjectCommand({ Bucket: outputs.RawBucketName, Key: answer.data.s3_key }),
	);
	const stored = Buffer.from(await object.Body!.transformToByteArray());
	if (
		!stored.equals(Buffer.from(body)) ||
		answer.data.s3_key !== `raw/${createHash('sha256').update(body).digest('hex')}.json`
	)
		throw new Error('The raw payload in S3 is not the batch that was posted');
	console.log('ok   the raw payload is in S3, byte for byte');

	const sqs = new SQSClient({ region: REGION });
	try {
		await poll('the provider.upserted event of the fixture record', 180, async () => {
			const { Messages } = await sqs.send(
				new ReceiveMessageCommand({
					QueueUrl: outputs.UpsertedProbeQueueUrl,
					MaxNumberOfMessages: 10,
					WaitTimeSeconds: 10,
				}),
			);
			let found = false;
			for (const message of Messages ?? []) {
				if (message.Body && isUpsertedEventOf(message.Body, runId)) found = true;
				// The probe queue is only ours to read; drain what it hands back, the run's own and any stale one.
				await sqs.send(
					new DeleteMessageCommand({ QueueUrl: outputs.UpsertedProbeQueueUrl, ReceiptHandle: message.ReceiptHandle! }),
				);
			}
			return found ? true : undefined;
		});
	} catch (error) {
		await explainFailure(outputs);
		throw error;
	}
	console.log('ok   the normalizer applied the record and published provider.upserted (version 1)');

	const dead = await sqs.send(
		new GetQueueAttributesCommand({
			QueueUrl: outputs.DeadLetterQueueUrl,
			AttributeNames: ['ApproximateNumberOfMessages'],
		}),
	);
	if (dead.Attributes?.['ApproximateNumberOfMessages'] !== '0') throw new Error('The dead-letter queue is not empty');
	console.log('ok   the dead-letter queue is empty');
}

export async function main(argv: string[]): Promise<number> {
	const { positionals, values } = parseArgs({
		args: argv,
		options: { stack: { type: 'string' } },
		allowPositionals: true,
	});
	const command = positionals[0];
	const stack = values.stack ?? '';
	if (!APP_STACK_NAME.test(stack)) throw new Error(`Refusing stack name '${stack}'`);
	if (process.env['AWS_ENDPOINT_URL']) throw new Error('The smoke targets the real account; unset AWS_ENDPOINT_URL');
	if (command === 'migrate') await migrate(stack);
	else if (command === 'ingest') await ingest(stack);
	else throw new Error('Usage: aws-smoke.ts migrate|ingest --stack proxyloom-<stage>');
	return 0;
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	});
}
