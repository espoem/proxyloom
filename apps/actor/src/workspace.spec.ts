import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');

describe('workspace configuration the actor depends on', () => {
	it('lists the root lint and format configs in the Nx sharedGlobals, so changing one invalidates cached results', () => {
		const nx = JSON.parse(readFileSync(join(ROOT, 'nx.json'), 'utf8')) as { namedInputs: { sharedGlobals: string[] } };
		expect(nx.namedInputs.sharedGlobals).toEqual(
			expect.arrayContaining(['{workspaceRoot}/.oxlintrc.json', '{workspaceRoot}/.oxfmtrc.json']),
		);
	});
});

describe('Actor Dockerfile', () => {
	const dockerfile = readFileSync(join(import.meta.dirname, '..', '.actor', 'Dockerfile'), 'utf8');
	const users = dockerfile.split('\n').filter((line) => /^USER\s/i.test(line.trim()));

	it('ends with a non-root USER, set before the CMD', () => {
		expect(users.length).toBeGreaterThan(0);
		const user = users.at(-1)?.trim().split(/\s+/)[1] ?? '';
		// A number, so a platform can check runAsNonRoot; uid 0 and the name root both mean root.
		expect(user).toMatch(/^[1-9][0-9]*(:[0-9]+)?$/);
		expect(dockerfile.lastIndexOf('USER ')).toBeLessThan(dockerfile.indexOf('CMD '));
	});
});
