import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Vitest resolves `./x.js` to `x.ts` and honours tsconfig conditions; plain Node does neither. A workflow step runs
// plain Node, so each script a workflow starts must link under it (teleward deploy 6, 2026-12-11: its smoke step
// failed on a `.js` specifier after a green deploy).
const workflows = new URL('../.github/workflows/', import.meta.url);
const repo = new URL('../', import.meta.url);
const started = [
	...new Set(
		readdirSync(workflows)
			.filter((name) => name.endsWith('.yml'))
			.flatMap((name) => [
				...readFileSync(new URL(name, workflows), 'utf8').matchAll(/\bnode (scripts\/[\w-]+\.ts)\b/g),
			])
			.map((match) => match[1]!),
	),
].toSorted();

describe('the scripts the workflows start', () => {
	it('are found in the workflows', () => expect(started).toContain('scripts/aws-smoke.ts'));

	it.each(started)('%s links under plain Node, with no Vite resolution', (script) => {
		const run = spawnSync(process.execPath, ['--import', './scripts/link-only-hooks.ts', script], {
			cwd: repo,
			encoding: 'utf8',
			env: { PATH: process.env['PATH'] },
		});
		// The hook's sentinel; importing the hook here would register it in this process too.
		expect(run.stderr).toContain('LINKED_ONLY');
	});
});
