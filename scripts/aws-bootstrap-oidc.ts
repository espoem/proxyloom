// One-time bootstrap of GitHub's access to the account (docs/runbooks/production.md, step "Bootstrap").
//
//   AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-bootstrap-oidc.ts            prints the plan, changes nothing
//   AWS_PROFILE=espoem AWS_REGION=eu-north-1 node scripts/aws-bootstrap-oidc.ts --apply    creates it (the owner runs this)
//
// Reuses the account's GitHub OIDC identity provider, which teleward's bootstrap may have created already: it looks the
// provider up by ARN, creates it only when it is missing, and never modifies or deletes it (teleward's roles trust it
// too). Creates the permissions boundary every role of the stacks must carry, the three
// customer managed policies that `cdk bootstrap --cloudformation-execution-policies` takes in place of
// AdministratorAccess, the deploy role (trusts only deploy.yml on main in the `production` environment) and the
// scheduled teardown role (teardown.yml on main, `production-teardown` environment, no reviewer). The deploy workflow
// refuses to start without the teardown role, so it is created unless `--deploy-role-only` is given. Run it BEFORE
// `cdk bootstrap`: the bootstrap command names these policies.
import {
	CreateOpenIDConnectProviderCommand,
	CreatePolicyCommand,
	CreatePolicyVersionCommand,
	CreateRoleCommand,
	DeletePolicyVersionCommand,
	GetPolicyCommand,
	GetOpenIDConnectProviderCommand,
	GetRoleCommand,
	IAMClient,
	ListPolicyVersionsCommand,
	PutRolePolicyCommand,
	UpdateAssumeRolePolicyCommand,
} from '@aws-sdk/client-iam';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildPlan, CDK_QUALIFIER, TOOLKIT_STACK_NAME, type Plan } from './aws-oidc-policy.ts';
import { REGION } from './proxyloom-names.ts';

const missing = (error: unknown) => error instanceof Error && /NoSuchEntity/.test(error.name);

/** A managed policy keeps five versions: makes room for one more by deleting the oldest that is not the default. */
async function pruneOldestVersion(iam: IAMClient, policyArn: string): Promise<void> {
	const { Versions = [] } = await iam.send(new ListPolicyVersionsCommand({ PolicyArn: policyArn }));
	if (Versions.length < 5) return;
	const [oldest] = Versions.filter((version) => !version.IsDefaultVersion).toSorted(
		(a, b) => (a.CreateDate?.getTime() ?? 0) - (b.CreateDate?.getTime() ?? 0),
	);
	if (!oldest?.VersionId) return;
	await iam.send(new DeletePolicyVersionCommand({ PolicyArn: policyArn, VersionId: oldest.VersionId }));
	console.log(`deleted the oldest version ${oldest.VersionId} of ${policyArn}`);
}

/** Creates the customer managed policy, or adds a version and makes it the default. */
async function upsertPolicy(iam: IAMClient, policy: { name: string; arn: string; document: unknown }): Promise<void> {
	const document = JSON.stringify(policy.document);
	try {
		await iam.send(new GetPolicyCommand({ PolicyArn: policy.arn }));
		await pruneOldestVersion(iam, policy.arn);
		await iam.send(
			new CreatePolicyVersionCommand({ PolicyArn: policy.arn, PolicyDocument: document, SetAsDefault: true }),
		);
		console.log(`policy exists, new version set: ${policy.name}`);
	} catch (error) {
		if (!missing(error)) throw error;
		await iam.send(
			new CreatePolicyCommand({
				PolicyName: policy.name,
				PolicyDocument: document,
				Tags: [{ Key: 'project', Value: 'proxyloom' }],
			}),
		);
		console.log(`created policy: ${policy.name}`);
	}
}

async function apply(plan: Plan, iam: IAMClient): Promise<void> {
	try {
		await iam.send(new GetOpenIDConnectProviderCommand({ OpenIDConnectProviderArn: plan.provider.arn }));
		console.log(`provider exists: ${plan.provider.arn}`);
	} catch (error) {
		if (!missing(error)) throw error;
		await iam.send(
			new CreateOpenIDConnectProviderCommand({
				Url: plan.provider.url,
				ClientIDList: [plan.provider.audience],
				Tags: [{ Key: 'shared', Value: 'github-actions-oidc' }],
			}),
		);
		console.log(`created provider: ${plan.provider.arn}`);
	}
	for (const policy of [plan.boundary, ...plan.executionPolicies]) await upsertPolicy(iam, policy);
	for (const role of plan.roles) {
		const trust = JSON.stringify(role.trust);
		try {
			await iam.send(new GetRoleCommand({ RoleName: role.name }));
			await iam.send(new UpdateAssumeRolePolicyCommand({ RoleName: role.name, PolicyDocument: trust }));
			console.log(`role exists, trust restated: ${role.name}`);
		} catch (error) {
			if (!missing(error)) throw error;
			await iam.send(
				new CreateRoleCommand({
					RoleName: role.name,
					AssumeRolePolicyDocument: trust,
					MaxSessionDuration: 3600,
					Description: `GitHub Actions of espoem/proxyloom (${role.subject})`,
					Tags: [{ Key: 'project', Value: 'proxyloom' }],
				}),
			);
			console.log(`created role: ${role.name}`);
		}
		await iam.send(
			new PutRolePolicyCommand({
				RoleName: role.name,
				PolicyName: 'proxyloom',
				PolicyDocument: JSON.stringify(role.policy),
			}),
		);
		console.log(`policy set: ${role.name}`);
	}
}

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			apply: { type: 'boolean', default: false },
			'deploy-role-only': { type: 'boolean', default: false },
			'write-documents': { type: 'string' },
		},
		strict: true,
	});
	if (env['AWS_REGION'] !== REGION) throw new Error(`Set AWS_REGION=${REGION}`);
	if (env['AWS_ENDPOINT_URL']) throw new Error('This script targets the real account; unset AWS_ENDPOINT_URL');
	const { Account } = await new STSClient({ region: REGION }).send(new GetCallerIdentityCommand({}));
	if (!Account) throw new Error('STS returned no account');
	const plan = buildPlan(Account, { teardownRole: !values['deploy-role-only'] });
	console.log(JSON.stringify(plan, null, 2));
	if (values['write-documents']) {
		// One file per document, for `aws accessanalyzer validate-policy` (docs/runbooks/production.md, step 2).
		const directory = values['write-documents'];
		mkdirSync(directory, { recursive: true });
		for (const role of plan.roles) {
			writeFileSync(join(directory, `trust-${role.name}.json`), JSON.stringify(role.trust));
			writeFileSync(join(directory, `identity-${role.name}.json`), JSON.stringify(role.policy));
		}
		for (const policy of [plan.boundary, ...plan.executionPolicies])
			writeFileSync(join(directory, `identity-${policy.name}.json`), JSON.stringify(policy.document));
		console.log(`\nWrote the documents to ${directory}`);
	}
	if (!values.apply) {
		console.log('\nDry run: nothing was changed. Review the plan, then rerun with --apply.');
		return 0;
	}
	await apply(plan, new IAMClient({ region: REGION }));
	console.log(
		`\nSet the repository variable AWS_DEPLOY_ROLE_ARN to arn:aws:iam::${Account}:role/${plan.roles[0]?.name}`,
		`\nThen bootstrap CDK: --qualifier ${CDK_QUALIFIER} --toolkit-stack-name ${TOOLKIT_STACK_NAME} --cloudformation-execution-policies ${plan.executionPolicies.map((policy) => policy.arn).join(',')}`,
	);
	return 0;
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2), process.env).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	});
}
