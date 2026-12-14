import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INGEST_FUNCTION_URL, INGEST_FUNCTION_URL_BASH, STACK_NAME_BASH } from './proxyloom-names.ts';

const read = (name: string) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const deploy = read('deploy.yml');
const teardown = read('teardown.yml');
/** The text of one job: from its key to the next job (or the end of the file). */
const repo = (path: string) => new URL(`../${path}`, import.meta.url);
const job = (name: string) => {
	const start = deploy.indexOf(`\n  ${name}:\n`);
	if (start < 0) throw new Error(`no job ${name}`);
	const next = deploy.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
	return next < 0 ? deploy.slice(start) : deploy.slice(start, start + 1 + next);
};

describe('the AWS workflows', () => {
	it('restores no pnpm store cache in any job that holds AWS or Apify credentials', () => {
		for (const text of [deploy, teardown]) {
			const uses = text.match(/uses: \.\/\.github\/actions\/setup-workspace\n(?: {8}.+\n)+/g) ?? [];
			expect(uses.length).toBeGreaterThan(0);
			for (const block of uses) expect(block).toContain('store-cache: "false"');
		}
	});

	it('runs the teardown every hour, so a forgotten stack is bounded by the next run (ADR 0009)', () =>
		expect(teardown).toContain('cron: "17 * * * *"'));

	it('gives the teardown its own environment, which the teardown role trusts, and not the deploy approval', () => {
		expect(teardown).toContain('environment: production-teardown');
		expect(teardown).not.toContain('environment: production\n');
		expect(deploy).toContain('environment: production\n');
	});

	it.each([
		['deploy.yml', deploy],
		['teardown.yml', teardown],
	])('%s refuses a ref other than main, whatever the environment allows', (_name, text) =>
		expect(text).toContain("github.ref == 'refs/heads/main'"),
	);

	it('offers one to four hours, defaulting to one, and validates the input again', () => {
		expect(deploy).toContain('options: ["1", "2", "3", "4"]');
		expect(deploy).toContain('default: "1"');
		expect(deploy).toContain('^[1-4]$');
	});

	it('offers 512, 1024 or 2048 MB for the accuracy evaluator, defaulting to 1024, and validates the input', () => {
		expect(deploy).toContain('options: ["512", "1024", "2048"]');
		expect(deploy).toContain('default: "1024"');
		expect(deploy).toContain("EVALUATOR_MEMORY_MB: ${{ inputs.evaluator_memory_mb || '1024' }}");
		expect(deploy).toContain('^(512|1024|2048)$');
	});

	it('pushes the Actor in a job of its own that waits for the deploy job, so after the production approval', () => {
		expect(job('apify-push')).toContain('needs: deploy');
		expect(job('apify-run')).toContain('needs: [deploy, apify-push]');
		expect(job('deploy')).toContain('needs: armed');
		expect(job('apify-push')).toContain('--wait-for-finish');
		expect(deploy).not.toContain('apify/push-actor-action');
	});

	it('keeps the Apify token and every AWS credential in different jobs', () => {
		for (const name of ['armed', 'apify-push', 'apify-run']) {
			expect(job(name)).not.toContain('id-token: write');
			expect(job(name)).not.toContain('configure-aws-credentials');
			expect(job(name)).not.toMatch(/\baws /);
		}
		expect(job('deploy')).toContain('id-token: write');
		expect(job('deploy')).not.toMatch(/APIFY_TOKEN|INGEST_TOKEN/);
	});

	it('runs the pinned apify-cli from node_modules, not an action, npx or a global install', () => {
		const push = job('apify-push');
		expect(push).toContain('tools/apify/node_modules/.bin/apify push');
		// The CLI is installed from its own lockfile, before the step that holds the token.
		expect(push.indexOf('working-directory: tools/apify')).toBeLessThan(push.indexOf('secrets.APIFY_TOKEN'));
		expect(deploy).not.toMatch(/\bnpx |\bnpm (i|install) |\bdlx /);
		const manifest = readFileSync(repo('tools/apify/package.json'), 'utf8');
		expect(manifest).toMatch(/"apify-cli": "\d+\.\d+\.\d+"/);
		// The tree is held to 14 days by pnpm itself, on every frozen install.
		expect(readFileSync(repo('tools/apify/pnpm-workspace.yaml'), 'utf8')).toMatch(/^minimumReleaseAge: 20160$/m);
		expect(readFileSync(repo('scripts/package.json'), 'utf8')).not.toContain('apify-cli');
	});

	it('hands each token over as the environment of one step, never on a command line or into the summary', () => {
		expect(deploy).not.toMatch(/--token|APIFY_TOKEN[^\n]*(echo|curl)|INGEST_TOKEN[^\n]*(echo|curl)/);
		expect(deploy.match(/secrets\.APIFY_TOKEN/g)).toHaveLength(2);
		expect(job('apify-run').match(/secrets\.INGEST_TOKEN/g)).toHaveLength(1);
	});

	it('hands the ingest URL to the Apify job as a job output and keeps it out of the job summary', () => {
		expect(job('deploy')).toContain('ingest_url: ${{ steps.url.outputs.ingest_url }}');
		expect(job('apify-run')).toContain('INGEST_URL: ${{ needs.deploy.outputs.ingest_url }}');
		expect(job('deploy')).toContain("OutputKey!='IngestUrl'");
	});

	it('bounds every wait of the deploy job so that their sum stays under the job timeout', () => {
		const deployJob = job('deploy');
		const jobCap = Number(/\n {4}timeout-minutes: (\d+)\n/.exec(deployJob)?.[1]);
		const caps = [...deployJob.matchAll(/\n {8}timeout-minutes: (\d+)\n/g)].map((m) => Number(m[1]));
		expect(caps.length).toBeGreaterThanOrEqual(6);
		expect(caps.reduce((sum, cap) => sum + cap, 0)).toBeLessThan(jobCap);
	});

	it('forwards to a teleward bus only when the repository variable names one', () => {
		expect(deploy).toContain('FORWARD_BUS_ARN: ${{ vars.TELEWARD_EVENT_BUS_ARN }}');
		expect(deploy).toContain('${FORWARD_BUS_ARN:+-c forwardBusArn="${FORWARD_BUS_ARN}"}');
	});
});

// Review F4, F5 and F7.
describe('the deploy workflow arms the teardown first', () => {
	it('runs the armed job before the deploy job, which waits for it', () => {
		expect(deploy).toMatch(/\n {2}armed:\n/);
		expect(job('deploy')).toContain('needs: armed');
	});

	it('refuses without the teardown variable, an active teardown workflow or a successful teardown run in 3 hours', () => {
		const armed = job('armed');
		expect(armed).toContain('AWS_TEARDOWN_ROLE_ARN');
		expect(armed).toContain('role/proxyloom-github-teardown$');
		expect(armed).toContain('actions/workflows/teardown.yml');
		expect(armed).toContain('"${state}" != "active"');
		expect(armed).toContain('--status success');
		// The run is not enough: its teardown job must have succeeded, which proves the environment and the role.
		expect(armed).toContain('select(.name == "teardown")');
		expect(armed).toContain('"${conclusion}" == "success"');
		expect(armed).toContain('> 10800');
		expect(armed).toContain('actions: read');
		expect(armed).not.toContain('id-token');
		// A mistyped start URL is found before anything is created.
		expect(armed).toContain('^https://nrpzs\\.uzis\\.cz/');
	});

	it('checks the teardown role exists before it creates anything', () => {
		const check = deploy.indexOf('iam get-role --role-name proxyloom-github-teardown');
		expect(check).toBeGreaterThan(0);
		expect(check).toBeLessThan(deploy.indexOf('Deploy the registry stack'));
	});
});

describe('the session of an hour is renewed before every long phase', () => {
	const steps = deploy.split('\n      - name: ');
	const index = (needle: string) => steps.findIndex((step) => step.startsWith(needle));

	it.each([
		'Build and push the images',
		'Deploy the stack',
		'Migrate the database',
		'Smoke - ingest',
		'Start the clock',
	])('renews just before %s', (name) => {
		expect(steps[index(name) - 1]).toContain('aws-actions/configure-aws-credentials');
	});

	it('keeps the role session at an hour', () => {
		expect(deploy).not.toMatch(/role-duration-seconds: (?!3600)/);
	});
});

const pass = (name: string) => {
	const start = deploy.indexOf(`- name: ${name}`);
	return deploy.slice(start, deploy.indexOf('- name:', start + 1));
};

describe('the expiry counts from the end of the deploy', () => {
	it('adds a grace to the passes that run while the deploy is going, and none to the last one', () => {
		for (const name of ['Deploy the registry stack', 'Deploy the stack']) expect(pass(name)).toContain('graceHours=2');
		const last = pass('Start the clock');
		expect(last).not.toContain('graceHours');
		expect(last).toContain('"${STACK}-registry" "${STACK}"');
	});

	it('does not tear down while a deploy run is in progress or queued, but not for one waiting on the approval', () => {
		expect(teardown).toMatch(/\n {2}teardown:\n {4}name: teardown\n {4}needs: \[wait, idle\]/);
		expect(teardown).toContain("needs.idle.outputs.busy != 'true'");
		for (const status of ['in_progress', 'queued']) expect(teardown).toContain(status);
		// A run waiting for approval can wait for 30 days; it would silence every hourly teardown meanwhile.
		expect(teardown).not.toMatch(/for status in [^;]*waiting/);
		expect(teardown).toContain('--workflow deploy.yml');
	});
});

describe('the deploy builds the images the stacks run', () => {
	const step = job('deploy').slice(job('deploy').indexOf('Build and push the images'));

	it('names for each service a Dockerfile that exists', () => {
		const named = [...step.matchAll(/dockerfile="(apps\/[^"$]+|apps\/\$\{service\}\/Dockerfile)"/g)].map((m) => m[1]);
		expect(named.length).toBeGreaterThanOrEqual(2);
		expect(step).toContain('[[ "${service}" != "normalizer" ]] || dockerfile="apps/normalizer/Dockerfile.lambda"');
		expect(step).toContain('-f "${dockerfile}"');
	});

	it('builds the normalizer from the Lambda image, not from the SQS worker of the Helm chart', () => {
		const lambda = readFileSync(repo('apps/normalizer/Dockerfile.lambda'), 'utf8');
		const worker = readFileSync(repo('apps/normalizer/Dockerfile'), 'utf8');
		expect(existsSync(repo('apps/normalizer/Dockerfile.lambda'))).toBe(true);
		expect(lambda).toMatch(/^FROM \$\{LAMBDA_PYTHON_IMAGE\}/m);
		expect(lambda).toContain('public.ecr.aws/lambda/python');
		expect(lambda).toContain('/opt/rds-global-bundle.pem');
		expect(lambda).toContain('proxyloom_normalizer.handler.handler');
		expect(worker).toContain('proxyloom_normalizer.worker');
		expect(worker).not.toContain('public.ecr.aws/lambda');
	});

	it('builds the ingest API from the image with Lambda Web Adapter', () => {
		const ingest = readFileSync(repo('apps/ingest/Dockerfile'), 'utf8');
		expect(ingest).toContain('aws-lambda-adapter');
	});

	it('is the file the docs name for the image check', () => {
		for (const doc of ['docs/runbooks/production.md', 'docs/adr/0009-aws-and-apify-deploy.md']) {
			const text = readFileSync(repo(doc), 'utf8');
			expect(text).not.toMatch(/-f apps\/normalizer\/Dockerfile\s/);
		}
	});
});

describe('the teardown after a deploy', () => {
	it('tears every deploy down after it ends, without waiting for the late schedule', () => {
		expect(teardown).toMatch(/workflow_run:.*\n    workflows: \[deploy\]\n    types: \[completed\]/);
		expect(teardown).toContain("github.event.workflow_run.head_branch == 'main'");
		// A deploy that did not finish is removed at once; a finished one once its expires-at has passed.
		expect(teardown).toContain("github.event.workflow_run.conclusion == 'success'");
		expect(teardown).toContain('STACK_INPUT: ${{ inputs.stack || needs.wait.outputs.stack }}');
	});
});

describe('the teardown renews its session between passes', () => {
	it('assumes the role again before each later pass, and a pass stops before its session ends', () => {
		// Three in the teardown job, one in the job that reads the expiry after a deploy.
		expect(teardown.match(/configure-aws-credentials@/g)).toHaveLength(4);
		for (const next of [2, 3]) expect(teardown).toContain(`Renew the teardown session (before pass ${next})`);
		expect(teardown.match(/--budget-minutes 40/g)).toHaveLength(3);
		expect(teardown.match(/role-duration-seconds: 3600/g)).toHaveLength(3);
		// The budget plus the slack of one poll stays well inside the hour.
		expect(teardown).toContain('"${code}" == "75"');
	});

	it('bounds the whole job by its passes', () => {
		const jobMinutes = Number(
			/\n {4}timeout-minutes: (\d+)\n {4}permissions:/.exec(teardown.slice(teardown.indexOf('\n  teardown:')))?.[1],
		);
		const passes = [...teardown.matchAll(/\n {8}timeout-minutes: (\d+)\n/g)].map((m) => Number(m[1]));
		expect(passes).toHaveLength(3);
		expect(passes.reduce((a, b) => a + b, 0)).toBeLessThan(jobMinutes);
	});
});

describe('the workflows spell the shared patterns as proxyloom-names.ts does', () => {
	it('uses the stack-name pattern of the teardown and the Function URL pattern of the deploy', () => {
		expect(teardown).toContain(STACK_NAME_BASH);
		expect(job('deploy')).toContain(INGEST_FUNCTION_URL_BASH);
		expect('https://abc123.lambda-url.eu-north-1.on.aws/').toMatch(INGEST_FUNCTION_URL);
		expect('https://abc123.lambda-url.eu-west-1.on.aws/').not.toMatch(INGEST_FUNCTION_URL);
		expect('https://evil.example/').not.toMatch(INGEST_FUNCTION_URL);
	});
});
