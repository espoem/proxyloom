// Fails when a package in the dependency tree of the `scripts` importer is younger than MIN_AGE_DAYS.
//
// That tree runs in the deploy workflows next to the Apify token (apify-cli) and next to the AWS role (the SDK clients), so
// a release inside the window is the one a compromised maintainer account would publish. pnpm's `minimumReleaseAge`
// gates the whole repository (about 95 entries here are younger than 14 days: dev tooling that renovate keeps current),
// so this check covers the tree that touches a credential and nothing else. A package that cannot be older goes in
// ALLOWED with the reason. Usage: node scripts/lockfile-age.ts [pnpm-lock.yaml]
import { readFileSync } from 'node:fs';
import * as z from 'zod/mini';
import { parseAllDocuments } from 'yaml';

export const MIN_AGE_DAYS = 14;
export const IMPORTER = 'scripts';

/** `name@version` -> why it may be younger than MIN_AGE_DAYS. Empty is the goal. */
export const ALLOWED: Readonly<Record<string, string>> = {
	'@types/node@26.6.11':
		'type declarations only (no code runs), shared with the rest of the workspace; 14 days old on 2026-12-10',
};

const Lockfile = z.object({
	importers: z.record(
		z.string(),
		z.object({
			dependencies: z.optional(z.record(z.string(), z.object({ version: z.string() }))),
			devDependencies: z.optional(z.record(z.string(), z.object({ version: z.string() }))),
		}),
	),
	snapshots: z.record(
		z.string(),
		z.object({
			dependencies: z.optional(z.record(z.string(), z.string())),
			optionalDependencies: z.optional(z.record(z.string(), z.string())),
		}),
	),
});

/** `1.2.3(peer@4)` -> `1.2.3`. */
const bare = (version: string) => version.replace(/\(.*$/, '');

/** Every `name@version` reachable from the importer's own dependencies. */
export function closure(lockText: string, importer = IMPORTER): string[] {
	// pnpm 12 writes the environment lockfile first and the project lockfile as a second document.
	const documents = parseAllDocuments(lockText).map((document) => document.toJS() as unknown);
	const found = documents.find(
		(document) => z.safeParse(Lockfile, document).success && JSON.stringify(document).includes(`"${importer}":`),
	);
	if (found === undefined) throw new Error(`The lockfile has no importer '${importer}'`);
	const lock = z.parse(Lockfile, found);
	const root = lock.importers[importer];
	if (!root) throw new Error(`The lockfile has no importer '${importer}'`);
	const byBare = new Map<string, string[]>();
	for (const key of Object.keys(lock.snapshots)) byBare.set(bare(key), [...(byBare.get(bare(key)) ?? []), key]);
	const seen = new Set<string>();
	const queue: string[] = Object.entries({ ...root.dependencies, ...root.devDependencies }).map(
		([name, { version }]) => `${name}@${version}`,
	);
	while (queue.length > 0) {
		const key = queue.pop()!;
		if (seen.has(key)) continue;
		seen.add(key);
		const snapshot = lock.snapshots[key] ?? lock.snapshots[byBare.get(bare(key))?.[0] ?? ''];
		for (const [name, version] of Object.entries({ ...snapshot?.dependencies, ...snapshot?.optionalDependencies }))
			queue.push(version.startsWith('npm:') ? version.slice(4) : `${name}@${version}`);
	}
	return [...new Set([...seen].map(bare))].toSorted();
}

/** The packages whose version was published less than `days` before `now`, with their age in days. */
export function tooYoung(
	published: ReadonlyMap<string, Date>,
	now: Date,
	days = MIN_AGE_DAYS,
	allowed: Readonly<Record<string, string>> = ALLOWED,
): { id: string; ageDays: number }[] {
	const found: { id: string; ageDays: number }[] = [];
	for (const [id, date] of published) {
		const ageDays = (now.getTime() - date.getTime()) / 86_400_000;
		if (ageDays < days && !(id in allowed)) found.push({ id, ageDays: Math.round(ageDays * 10) / 10 });
	}
	return found.toSorted((a, b) => a.ageDays - b.ageDays);
}

const Packument = z.object({ time: z.record(z.string(), z.string()) });

async function publishedAt(id: string): Promise<Date> {
	const at = id.lastIndexOf('@');
	const name = id.slice(0, at);
	const version = id.slice(at + 1);
	for (let attempt = 1; ; attempt++) {
		try {
			const response = await fetch(`https://registry.npmjs.org/${name.replaceAll('/', '%2F')}`, {
				signal: AbortSignal.timeout(60_000),
			});
			if (!response.ok) throw new Error(`registry answered ${response.status}`);
			const time = z.parse(Packument, await response.json()).time[version];
			if (!time) throw new Error('no publish time');
			return new Date(time);
		} catch (error) {
			if (attempt >= 4)
				throw new Error(`${id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
			await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
		}
	}
}

async function main(): Promise<void> {
	const ids = closure(readFileSync(process.argv[2] ?? 'pnpm-lock.yaml', 'utf8'));
	const published = new Map<string, Date>();
	let next = 0;
	await Promise.all(
		Array.from({ length: 8 }, async () => {
			for (let index = next++; index < ids.length; index = next++)
				published.set(ids[index]!, await publishedAt(ids[index]!));
		}),
	);
	const young = tooYoung(published, new Date());
	console.log(`${ids.length} packages in the tree of ${IMPORTER}; ${young.length} younger than ${MIN_AGE_DAYS} days`);
	for (const { id, ageDays } of young) console.error(`  ${id}: ${ageDays} days old`);
	if (young.length > 0) process.exitCode = 1;
}

if (import.meta.main) {
	await main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
