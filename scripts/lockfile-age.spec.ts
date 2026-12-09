import { describe, expect, it } from 'vitest';
import { ALLOWED, closure, tooYoung } from './lockfile-age.ts';

const lock = `
lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      other:
        specifier: 1.0.0
        version: 1.0.0
  scripts:
    devDependencies:
      tool:
        specifier: 2.0.0
        version: 2.0.0
snapshots:
  other@1.0.0: {}
  tool@2.0.0(peer@1.0.0):
    dependencies:
      lib: 3.1.0
      alias: npm:real@4.0.0
    optionalDependencies:
      native: 5.0.0
  lib@3.1.0:
    dependencies:
      leaf: 1.0.0
  real@4.0.0: {}
  native@5.0.0: {}
  leaf@1.0.0: {}
  peer@1.0.0: {}
`;

describe('closure', () => {
	it('is the tree of the importer: dependencies, optional ones and aliases, peer suffixes dropped, nothing of another importer', () => {
		expect(closure(lock)).toEqual(['leaf@1.0.0', 'lib@3.1.0', 'native@5.0.0', 'real@4.0.0', 'tool@2.0.0']);
	});

	it('refuses an importer the lockfile does not have', () => {
		expect(() => closure(lock, 'missing')).toThrow('no importer');
	});

	it('reads a lockfile with the environment document in front of the project document', () => {
		expect(closure(`---\nlockfileVersion: '9.0'\nimporters:\n  .: {}\nsnapshots: {}\n---\n${lock}`)).toHaveLength(5);
	});
});

describe('tooYoung', () => {
	const now = new Date('2026-12-09T00:00:00Z');
	const published = new Map([
		['old@1.0.0', new Date('2026-11-01T00:00:00Z')],
		['edge@1.0.0', new Date('2026-11-25T00:00:00Z')],
		['young@1.0.0', new Date('2026-12-05T00:00:00Z')],
		['allowed@1.0.0', new Date('2026-12-08T00:00:00Z')],
	]);

	it('lists what is younger than 14 days, newest first, unless it is allowed', () => {
		expect(tooYoung(published, now, 14, { 'allowed@1.0.0': 'reason' })).toEqual([{ id: 'young@1.0.0', ageDays: 4 }]);
	});

	it('counts exactly 14 days as old enough', () =>
		expect(tooYoung(published, now, 14, {}).map((p) => p.id)).not.toContain('edge@1.0.0'));

	it('keeps every allowance reasoned', () => {
		for (const reason of Object.values(ALLOWED)) expect(reason.length).toBeGreaterThan(20);
	});
});
