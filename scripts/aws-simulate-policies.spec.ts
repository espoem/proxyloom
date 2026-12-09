import { describe, expect, it } from 'vitest';
import { cases } from './aws-simulate-policies.ts';

describe('the policy simulation cases', () => {
	const all = cases('111111111111');

	it('are unique and cover allowed and denied outcomes of every document', () => {
		expect(new Set(all.map((test) => test.name)).size).toBe(all.length);
		for (const policy of ['execution', 'boundary', 'deploy', 'teardown'] as const) {
			const mine = all.filter((test) => test.policy === policy);
			expect(mine.some((test) => test.expect !== 'allowed')).toBe(true);
		}
		expect(all.filter((test) => test.expect === 'allowed').length).toBeGreaterThan(5);
	});

	it('name the explicit denies of the boundary removal and of the bootstrap roles', () => {
		const explicit = all.filter((test) => test.expect === 'explicitDeny').map((test) => test.name);
		expect(explicit).toEqual(
			expect.arrayContaining([
				'remove the boundary from a role',
				'rewrite the trust of the teardown role',
				'create the deploy role again',
			]),
		);
	});

	it('prove the isolation from teleward in every document, and the one bridge in the boundary', () => {
		for (const policy of ['execution', 'boundary', 'deploy', 'teardown'] as const)
			expect(
				all.some((test) => test.policy === policy && /teleward/.test(test.name) && test.expect === 'explicitDeny'),
			).toBe(true);
		expect(
			all.find((test) => test.name === 'a stack role publishes the upserted event to the teleward bus')?.expect,
		).toBe('allowed');
	});

	it('refuses PutEvents on the default bus, on a bus of no project and on the teleward bus for another event type', () => {
		const refused = new Set(
			all.filter((test) => test.action === 'events:PutEvents' && test.expect === 'denied').map((test) => test.name),
		);
		expect(refused).toEqual(
			new Set([
				'a stack role publishes another event type to the teleward bus',
				'a stack role publishes to the teleward bus without naming an event type',
				'a stack role publishes to the default bus',
				'a stack role publishes to a bus of no project',
				'a stack role publishes to a teleward bus in another account',
			]),
		);
	});

	it('proves the teardown role cannot delete the CDK toolkit', () => {
		const names = all.filter((test) => test.policy === 'teardown' && /toolkit/.test(test.name));
		expect(names).toHaveLength(3);
		for (const test of names) expect(test.expect).toBe('explicitDeny');
	});
});
