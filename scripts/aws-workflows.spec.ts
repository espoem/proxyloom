import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const deploy = read('deploy.yml');
const teardown = read('teardown.yml');

describe('the AWS workflows', () => {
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

	it('builds the Actor before it creates anything in AWS, and gates the run on the build status', () => {
		const push = deploy.indexOf('apify/push-actor-action@');
		expect(push).toBeGreaterThan(0);
		expect(push).toBeLessThan(deploy.indexOf('Deploy the registry stack'));
		expect(deploy).toContain('steps.actor.outputs.build-status');
		expect(deploy).toMatch(/apify\/push-actor-action@[0-9a-f]{40} # v/);
	});

	it('hands the Apify token over as the environment of one step and as the push input, never on a command line', () => {
		expect(deploy).not.toMatch(/--token|APIFY_TOKEN[^\n]*(echo|curl)/);
		expect(deploy.match(/secrets\.APIFY_TOKEN/g)).toHaveLength(2);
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
		expect(deploy).toMatch(/\n {2}deploy:\n {4}needs: armed\n/);
	});

	it('refuses without the teardown variable, an active teardown workflow or a successful teardown run in 3 hours', () => {
		const armed = deploy.slice(deploy.indexOf('\n  armed:'), deploy.indexOf('\n  deploy:'));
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
		expect(teardown).toMatch(/\n {2}teardown:\n {4}name: teardown\n {4}needs: idle/);
		expect(teardown).toContain("needs.idle.outputs.busy != 'true'");
		for (const status of ['in_progress', 'queued']) expect(teardown).toContain(status);
		// A run waiting for approval can wait for 30 days; it would silence every hourly teardown meanwhile.
		expect(teardown).not.toMatch(/for status in [^;]*waiting/);
		expect(teardown).toContain('--workflow deploy.yml');
	});
});
