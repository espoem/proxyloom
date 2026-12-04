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
		expect(all.find((test) => test.name === 'a stack role publishes an event to the teleward bus')?.expect).toBe(
			'allowed',
		);
	});
});
