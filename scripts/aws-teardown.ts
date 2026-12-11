// Tears down TTL deployments (docs/runbooks/production.md, docs/adr/0009).
//
//   bun/node scripts/aws-teardown.ts --expired [--dry-run]     every stack whose expires-at has passed
//   node scripts/aws-teardown.ts --stack proxyloom-demo [--dry-run]
//
// With AWS_ENDPOINT_URL set it must be a local floci (the dry-run in CI); without it, it talks to the real account in
// eu-north-1 with the credentials of the environment. The logic is in aws-teardown-run.ts and aws-teardown-core.ts.
import {
	CloudFormationClient,
	ListStackResourcesCommand,
	DeleteStackCommand,
	DescribeStacksCommand,
	paginateDescribeStacks,
	type Stack,
} from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, DeleteLogGroupCommand, DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
	DeleteNetworkInterfaceCommand,
	DeleteSecurityGroupCommand,
	DescribeNetworkInterfacesCommand,
	DescribeSecurityGroupsCommand,
	EC2Client,
} from '@aws-sdk/client-ec2';
import {
	CreateDBSnapshotCommand,
	DescribeDBInstancesCommand,
	DescribeDBSnapshotsCommand,
	RDSClient,
} from '@aws-sdk/client-rds';
import { parseArgs } from 'node:util';
import { assertLocalEndpoint } from './endpoint-guard.ts';
import {
	deletionOrder,
	expiredStacks,
	orphanStages,
	type LeftoverAction,
	type ManagedArns,
	type StackSummary,
	type TaggedResource,
} from './aws-teardown-core.ts';
import { REGION, STACK_NAME } from './proxyloom-names.ts';
import { GetResourcesCommand, ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import {
	isPause,
	outcomeOf,
	PAUSED_EXIT_CODE,
	tearDownStack,
	type Backend,
	type StackReport,
} from './aws-teardown-run.ts';

const missing = (error: unknown, pattern: RegExp) =>
	error instanceof Error && pattern.test(`${error.name} ${error.message}`);

const record = (items: { Key?: string; Value?: string }[] | undefined) =>
	Object.fromEntries((items ?? []).flatMap((item) => (item.Key ? [[item.Key, item.Value ?? '']] : [])));

/** A resource that the account no longer has counts as absent; any other error is real. */
async function exists(check: () => Promise<boolean>): Promise<boolean> {
	try {
		return await check();
	} catch (error) {
		if (missing(error, /NotFound|does not exist|InvalidGroup/)) return false;
		throw error;
	}
}

function summarize(stack: Stack): StackSummary & { createdAt: Date } {
	return {
		name: stack.StackName ?? '',
		status: stack.StackStatus ?? '',
		tags: record(stack.Tags),
		outputs: Object.fromEntries(
			(stack.Outputs ?? []).flatMap((o) => (o.OutputKey ? [[o.OutputKey, o.OutputValue ?? '']] : [])),
		),
		createdAt: stack.CreationTime ?? new Date(0),
	};
}

function awsBackend(config: { endpoint?: string }): Backend & { listStacks(): Promise<StackSummary[]> } {
	const base = {
		region: REGION,
		...(config.endpoint
			? { endpoint: config.endpoint, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }
			: {}),
	};
	const cfn = new CloudFormationClient(base);
	const rds = new RDSClient(base);
	const ec2 = new EC2Client(base);
	const logs = new CloudWatchLogsClient(base);
	const tagging = new ResourceGroupsTaggingAPIClient(base);

	return {
		async listStacks() {
			const stacks: StackSummary[] = [];
			for await (const page of paginateDescribeStacks({ client: cfn }, {}))
				stacks.push(...(page.Stacks ?? []).map(summarize));
			return stacks;
		},
		async describeStack(name) {
			try {
				const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: name }));
				return Stacks?.[0] ? summarize(Stacks[0]) : undefined;
			} catch (error) {
				if (missing(error, /does not exist/)) return undefined;
				throw error;
			}
		},
		async describeDatabase(identifier) {
			try {
				const { DBInstances } = await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: identifier }));
				return DBInstances?.[0] ? { status: DBInstances[0].DBInstanceStatus ?? '' } : undefined;
			} catch (error) {
				if (missing(error, /DBInstanceNotFound/)) return undefined;
				throw error;
			}
		},
		async describeSnapshot(identifier) {
			try {
				const { DBSnapshots } = await rds.send(new DescribeDBSnapshotsCommand({ DBSnapshotIdentifier: identifier }));
				return DBSnapshots?.[0] ? { status: DBSnapshots[0].Status ?? '' } : undefined;
			} catch (error) {
				if (missing(error, /DBSnapshotNotFound/)) return undefined;
				throw error;
			}
		},
		async createSnapshot(databaseIdentifier, snapshotIdentifier) {
			await rds.send(
				new CreateDBSnapshotCommand({
					DBInstanceIdentifier: databaseIdentifier,
					DBSnapshotIdentifier: snapshotIdentifier,
					Tags: [{ Key: 'project', Value: 'proxyloom' }],
				}),
			);
		},
		async deleteStack(name) {
			await cfn.send(new DeleteStackCommand({ StackName: name }));
		},
		async inspectManaged(recorded: ManagedArns) {
			const existing = new Set<string>();
			for (const arn of recorded.securityGroups) {
				const id = arn.split('/').pop() ?? '';
				if (
					await exists(
						async () =>
							((await ec2.send(new DescribeSecurityGroupsCommand({ GroupIds: [id] }))).SecurityGroups ?? []).length > 0,
					)
				)
					existing.add(arn);
			}
			for (const arn of recorded.logGroups) {
				const name = logGroupName(arn);
				const { logGroups } = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: name }));
				if ((logGroups ?? []).some((group) => group.logGroupName === name)) existing.add(arn);
			}
			return { existing };
		},
		async deleteLeftover(action: LeftoverAction) {
			switch (action.kind) {
				case 'security-group':
					await ec2.send(new DeleteSecurityGroupCommand({ GroupId: action.arn.split('/').pop() ?? '' }));
					return;
				case 'log-group':
					await logs.send(new DeleteLogGroupCommand({ logGroupName: logGroupName(action.arn) }));
			}
		},
		async taggedResources() {
			const found: TaggedResource[] = [];
			let PaginationToken: string | undefined;
			do {
				const page = await tagging.send(
					new GetResourcesCommand({
						TagFilters: [{ Key: 'project', Values: ['proxyloom'] }],
						ResourceTypeFilters: ['ec2:security-group'],
						...(PaginationToken ? { PaginationToken } : {}),
					}),
				);
				for (const item of page.ResourceTagMappingList ?? [])
					if (item.ResourceARN) found.push({ arn: item.ResourceARN, tags: record(item.Tags) });
				PaginationToken = page.PaginationToken || undefined;
			} while (PaginationToken);
			return found;
		},
		async stackResourceIds(name) {
			const ids = new Set<string>();
			try {
				let NextToken: string | undefined;
				do {
					const page = await cfn.send(
						new ListStackResourcesCommand({ StackName: name, ...(NextToken ? { NextToken } : {}) }),
					);
					for (const item of page.StackResourceSummaries ?? [])
						if (item.PhysicalResourceId) ids.add(item.PhysicalResourceId);
					NextToken = page.NextToken;
				} while (NextToken);
			} catch (error) {
				if (!missing(error, /does not exist/)) throw error;
			}
			return ids;
		},
		async detachedFunctionInterfaces(stack) {
			const { NetworkInterfaces = [] } = await ec2.send(
				new DescribeNetworkInterfacesCommand({
					Filters: [
						{ Name: 'status', Values: ['available'] },
						{ Name: 'description', Values: [`AWS Lambda VPC ENI-${stack}-*`] },
					],
				}),
			);
			return NetworkInterfaces.flatMap((eni) => (eni.NetworkInterfaceId ? [eni.NetworkInterfaceId] : []));
		},
		async deleteNetworkInterface(id) {
			await ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: id }));
		},
		async strayLogGroups(prefix) {
			const arns: string[] = [];
			const { logGroups } = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: prefix }));
			for (const group of logGroups ?? []) if (group.arn) arns.push(group.arn);
			return arns;
		},
	};
}

/** `arn:aws:logs:eu-north-1:111111111111:log-group:/proxyloom/x:*` gives `/proxyloom/x`. */
export function logGroupName(arn: string): string {
	return arn.replace(/^arn:aws:logs:[^:]+:\d{12}:log-group:/, '').replace(/:\*$/, '');
}

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			expired: { type: 'boolean', default: false },
			stack: { type: 'string', multiple: true, default: [] },
			'dry-run': { type: 'boolean', default: false },
			'deadline-minutes': { type: 'string', default: '45' },
			// The role session lasts an hour: a pass stops waiting before that and the next pass (new session) goes on.
			'budget-minutes': { type: 'string', default: '50' },
		},
		strict: true,
	});
	const endpoint = env['AWS_ENDPOINT_URL'];
	if (endpoint)
		assertLocalEndpoint(
			endpoint,
			false,
			'Unset AWS_ENDPOINT_URL to tear down the real account (the endpoint override is for floci only).',
		);
	if (env['AWS_REGION'] && env['AWS_REGION'] !== REGION) throw new Error(`AWS_REGION must be ${REGION}`);
	if (!values.expired && values.stack.length === 0) throw new Error('Pass --expired or --stack NAME');
	for (const name of values.stack) if (!STACK_NAME.test(name)) throw new Error(`Refusing stack name '${name}'`);
	const deadlineMinutes = Number(values['deadline-minutes']);
	if (!Number.isInteger(deadlineMinutes) || deadlineMinutes < 1 || deadlineMinutes > 180)
		throw new Error('--deadline-minutes must be 1..180');

	const budgetMinutes = Number(values['budget-minutes']);
	if (!Number.isInteger(budgetMinutes) || budgetMinutes < 1 || budgetMinutes > 55)
		throw new Error('--budget-minutes must be 1..55');
	const budgetEndsAt = Date.now() + budgetMinutes * 60_000;
	let paused = false;
	const backend = awsBackend(endpoint ? { endpoint } : {});
	const all = await backend.listStacks();
	const wanted = values.expired
		? expiredStacks(all, new Date())
		: all.filter((stack) => values.stack.includes(stack.name));
	const names = deletionOrder(wanted).map((stack) => stack.name);
	for (const name of values.stack) if (!all.some((stack) => stack.name === name)) names.push(name);
	if (values.expired) {
		// Stacks that are gone but left tagged resources (an interrupted run, a deploy that failed early).
		const live = all.map((stack) => stack.name);
		for (const orphan of orphanStages(await backend.taggedResources(), live))
			if (!names.includes(orphan)) names.push(orphan);
	}
	console.log(
		`teardown${values['dry-run'] ? ' (dry run)' : ''}: ${names.length === 0 ? 'nothing to do' : names.join(', ')}`,
	);

	const reports: StackReport[] = [];
	let failed = false;
	// A registry stack exports the repositories its application stack imports: while that stack stands, CloudFormation
	// cancels the registry's delete, so trying would only wait out the deadline.
	const standing = new Set<string>();
	for (const name of names) {
		const application = name.replace(/-registry$/, '');
		if (application !== name && standing.has(application)) {
			failed = true;
			console.error(`${name}: not deleted, ${application} still stands and imports its exports`);
			continue;
		}
		try {
			reports.push(
				await tearDownStack(backend, name, {
					dryRun: values['dry-run'],
					deadlineMs: deadlineMinutes * 60_000,
					pollMs: 15_000,
					retryPauseMs: 240_000,
					requireDue: values.expired,
					budgetEndsAt,
					clock: { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
					log: (line) => console.log(line),
				}),
			);
		} catch (error) {
			standing.add(name);
			if (isPause(error)) {
				paused = true;
				console.error(`${name}: ${error instanceof Error ? error.message : String(error)}; the next pass continues`);
				break;
			}
			failed = true;
			console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const outcome = outcomeOf(reports);
	if (outcome.failed) failed = true;
	for (const warning of outcome.warnings) console.error(warning);
	for (const report of reports) {
		console.log(
			JSON.stringify({
				...report,
				leftoversDeleted: report.leftoversDeleted.length,
				leftoversPlanned: report.leftoversPlanned.map((a) => `${a.kind} ${a.arn}`),
				leftoversRemaining: report.leftoversRemaining.map((a) => `${a.kind} ${a.arn}`),
			}),
		);
	}
	if (failed) return 1;
	return paused ? PAUSED_EXIT_CODE : 0;
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2), process.env).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	});
}
