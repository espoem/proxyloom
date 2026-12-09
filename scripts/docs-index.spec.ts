import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codeOf, hashCommentsRemoved, typescriptCode } from './code-text.ts';
import { gitFiles, linkTargets } from './doc-links.ts';

const root = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/** The cells of every row of the first Markdown table whose header row starts with `firstHeader`. */
function tableRows(text: string, firstHeader: string): string[][] {
	const lines = text.split('\n');
	const start = lines.findIndex((line) => line.startsWith(`| ${firstHeader}`));
	if (start === -1) throw new Error(`no table starting with ${firstHeader}`);
	const rows: string[][] = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith('|')) break;
		rows.push(
			line
				.slice(1, -1)
				.split(/ \| /)
				.map((cell) => cell.trim()),
		);
	}
	return rows;
}

/**
 * What each matrix row has to show, so the table cannot cite a file or an ADR that is not about the technology.
 * `where` and `proof` are identifiers that must occur in the code (comments, docstrings and prose removed) of at least
 * one linked source file and one linked test; `adr` must occur in the text of every linked ADR (a row with no ADR says
 * "none" and has no `adr`).
 */
const COVERAGE: Record<string, { where: RegExp; proof: RegExp; adr?: RegExp }> = {
	FastAPI: { where: /\bFastAPI\b/, proof: /\bTestClient\b/, adr: /FastAPI/ },
	Pydantic: { where: /\bBaseModel\b/, proof: /\bValidationError\b/, adr: /Pydantic/ },
	'Apify Actor': { where: /\bActor\.init\b|\bapify\/actor-node\b/, proof: /'main\.js'/, adr: /Apify/ },
	'Rotating HTTP proxy': {
		where: /\bcomputeGcraParameters\b|\bcreateRotatorProxyServer\b/,
		proof: /\bcreateRotatorProxyServer\b|\bInMemoryRateLimitStore\b/,
		adr: /GCRA/,
	},
	'Event-driven': { where: /\bput_events_checked\b/, proof: /\b_consume\b|\bput_events_checked\b/, adr: /outbox/i },
	OpenTelemetry: {
		where: /\bTracerProvider\b|\bstartNodeSdk\b/,
		proof: /\bstartActorTelemetry\b|\bbuild_tracer_provider\b/,
		adr: /OpenTelemetry/,
	},
	'AWS Lambda': {
		where: /\bdef handler\b|\bDockerImageFunction\b/,
		proof: /\bAWS::Lambda::Function\b|\bhandler\.parse_message\b/,
		adr: /Lambda/,
	},
	Kubernetes: {
		where: /\bkind: NetworkPolicy\b/,
		proof: /\bNetworkPolicy\b|\bkind create cluster\b/,
		adr: /Kubernetes/,
	},
	Containers: { where: /^FROM |^services:/m, proof: /\brun --rm\b|'Dockerfile'/, adr: /image/i },
	Monorepo: {
		where: /\bnamedInputs\b|^packages:|\[tool\.uv\.workspace\]/m,
		proof: /\bnx affected\b|\bsharedGlobals\b/,
		adr: /Nx/,
	},
};
const rule = (technology: string) => Object.entries(COVERAGE).find(([key]) => technology.startsWith(key))?.[1];

// A test is a spec or a pytest file, a shell script that checks something (not one that builds), or the CI workflow.
const isTest = (path: string) =>
	/(?:\.spec\.ts|\.test\.ts|(?:^|\/)[a-z0-9-]*(?:check|smoke|validate|probe)[a-z0-9-]*\.sh|(?:^|\/)test_[a-z0-9_]+\.py|^\.github\/workflows\/ci\.yml)$/.test(
		path,
	);

describe('the README coverage matrix', () => {
	const rows = tableRows(read('README.md'), 'Technology');
	// The proxyloom-owned entries of the must-have list in the spec.
	const required = [
		'FastAPI',
		'Pydantic',
		'Apify Actor',
		'Rotating HTTP proxy',
		'Event-driven',
		'OpenTelemetry',
		'AWS Lambda',
		'Kubernetes',
		'Containers',
		'Monorepo',
	];

	it.each(required)('has a row for %s', (name) => {
		expect(rows.some(([technology]) => technology!.startsWith(name))).toBe(true);
	});

	it('has exactly the rows of the coverage rules of this test', () => {
		const keys = Object.keys(COVERAGE);
		const named = rows.map(([technology]) => keys.find((key) => technology!.startsWith(key)));
		expect(named.filter((key) => key === undefined)).toEqual([]);
		expect(new Set(named).size).toBe(keys.length);
	});

	it('gives every row a file, a proof and an ADR link (or says there is none)', () => {
		for (const [, where, proof, adr] of rows) {
			expect(linkTargets(where!).length).toBeGreaterThan(0);
			expect(linkTargets(proof!).length).toBeGreaterThan(0);
			expect(adr!.startsWith('none') || linkTargets(adr!).length > 0).toBe(true);
		}
	});

	it('cites an ADR only when it names the technology, and the link points at an ADR', () => {
		const problems: string[] = [];
		for (const [technology, , , adr] of rows) {
			const wanted = rule(technology!)!;
			if (adr!.startsWith('none')) {
				if (wanted.adr) problems.push(`${technology}: the row says none but a rule names an ADR`);
				continue;
			}
			for (const href of linkTargets(adr!)) {
				if (!/^docs\/adr\/\d{4}-[a-z0-9-]+\.md$/.test(href)) problems.push(`${technology}: ${href} is not an ADR`);
				else if (!wanted.adr?.test(read(href))) problems.push(`${technology}: ${href} does not mention it`);
			}
		}
		expect(problems).toEqual([]);
	});

	it('links source files that use the technology and tests that exist and exercise it, matched in code only', () => {
		const problems: string[] = [];
		const linked = rows.map(([technology, where, proof]) => ({
			technology: technology!,
			where: linkTargets(where!),
			proof: linkTargets(proof!),
		}));
		const code = codeOf(root, [...new Set(linked.flatMap((row) => [...row.where, ...row.proof]))]);
		for (const { technology, where, proof } of linked) {
			const wanted = rule(technology)!;
			if (!where.some((href) => wanted.where.test(code[href]!))) problems.push(`${technology}: no linked file uses it`);
			for (const href of proof) if (!isTest(href)) problems.push(`${technology}: ${href} is not a test`);
			const tests = proof.filter((href) => isTest(href) && !href.startsWith('.github/'));
			if (!tests.some((href) => wanted.proof.test(code[href]!)))
				problems.push(`${technology}: no linked test exercises it`);
		}
		expect(problems).toEqual([]);
	});

	it('sends every other technology of the spec to the teleward repository and claims no file for them', () => {
		const readme = read('README.md');
		const section = readme.slice(readme.indexOf('### Owned by teleward'), readme.indexOf('## Accuracy evaluation'));
		expect(linkTargets(section)).toContain('https://github.com/espoem/teleward');
		// The must-have list of the spec (line 9) minus the ten that proxyloom owns, which have rows above.
		const teleward = [
			'React,',
			'Redux Toolkit',
			'redux-saga',
			'React Router',
			'TypeScript',
			'MSE SourceBuffer',
			'WebSockets',
			'Server-Sent Events',
			'multi-camera video grid',
			'Express',
			'GraphQL',
			'PostgreSQL',
			'FHIR telemedicine API',
			'TanStack AI',
			'React Hook Form',
			'Zod (mini)',
			'SEO',
			'Web Vitals',
			'AWS ECS Express Mode',
			'Clean Architecture',
		];
		for (const name of teleward) expect(section).toContain(name);
		for (const [technology] of rows) expect(technology).not.toMatch(/React|Redux|GraphQL|TanStack|Express/);
	});

	it('credits both Sources with their licence', () => {
		const readme = read('README.md');
		const section = readme.slice(readme.indexOf('## Sources and licences'), readme.indexOf('## Quick start'));
		expect(section).toContain('CC BY 4.0');
		expect(section).toContain('ÚZIS ČR');
		expect(section).toContain('European Medicines Agency');
		expect(linkTargets(section)).toEqual(
			expect.arrayContaining([
				'https://creativecommons.org/licenses/by/4.0/',
				'https://www.ema.europa.eu/en/about-us/legal-notice',
			]),
		);
	});
});

describe('the code a guard reads', () => {
	const dir = mkdtempSync(join(tmpdir(), 'code-text-'));
	mkdirSync(join(dir, 'scripts'));
	writeFileSync(join(dir, 'scripts', 'py_code_text.py'), read('scripts/py_code_text.py'));
	const write = (name: string, text: string) => {
		writeFileSync(join(dir, name), text);
		return codeOf(dir, [name])[name]!;
	};

	it('drops a TypeScript comment but keeps the code and a string that looks like a comment', () => {
		const code = typescriptCode('a.ts', "// GCRA here\n/* Foo */ const url = 'https://x'; // tail Bar\n");
		expect(code).toContain("'https://x'");
		expect(code).not.toMatch(/GCRA|Foo|Bar/);
	});

	it('drops a Python comment and a docstring but keeps the code', () => {
		const code = write(
			'a.py',
			'"""FastAPI module."""\n\n# FastAPI comment\n\ndef handler():\n\t"""FastAPI docstring."""\n\treturn TestClient\n',
		);
		expect(code).toContain('TestClient');
		expect(code).not.toContain('FastAPI');
	});

	it('drops full-line hash comments of YAML, Dockerfiles and shell', () => {
		expect(hashCommentsRemoved('# NetworkPolicy\nkind: Service\n  # NetworkPolicy\n')).toBe('kind: Service\n');
	});

	it('does not satisfy a rule from a comment', () => {
		expect(COVERAGE['FastAPI']!.where.test(write('b.py', '# FastAPI\nx = 1\n'))).toBe(false);
		expect(COVERAGE['FastAPI']!.where.test(write('c.py', 'from fastapi import FastAPI\napp = FastAPI()\n'))).toBe(true);
	});
});

describe('the ADR index', () => {
	const files = readdirSync(join(root, 'docs/adr')).filter((name) => /^\d{4}-.+\.md$/.test(name));
	const index = tableRows(read('docs/adr/README.md'), 'ADR');

	it('lists every ADR file once, from 0001 without a gap or a repeated number', () => {
		expect(index.map(([adr]) => linkTargets(adr!)[0])).toEqual(files.toSorted());
		expect(files.toSorted().map((name) => Number(name.slice(0, 4)))).toEqual(files.map((_, i) => i + 1));
	});

	it('shows the status and title each ADR states, and the number in its heading', () => {
		for (const [adr, title, status] of index) {
			const file = linkTargets(adr!)[0]!;
			const text = read(`docs/adr/${file}`);
			expect(status).toBe(/^- Status: (.+)$/m.exec(text)![1]!.trim().toLowerCase());
			expect(text.split('\n')[0]).toBe(`# ${Number(file.slice(0, 4))}. ${title}`);
		}
	});
});

/** Lower case with every separator removed, so `Natural key`, `natural_key` and `naturalKey` agree. */
const squash = (text: string) => text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, '');

describe('the glossary', () => {
	const glossary = read('GLOSSARY.md');
	const terms = [...glossary.matchAll(/^- \*\*(.+?)\*\*/gm)].map(([, term]) => term!);

	it('defines each term once', () => {
		expect(terms.filter((term, i) => terms.indexOf(term) !== i)).toEqual([]);
	});

	it('has no section named after a ticket or a slice number', () => {
		expect(glossary).not.toMatch(/^## .*\b(?:ticket|slice) \d+/im);
	});

	// Code and configuration (comments removed) and the documents outside the glossary: where a term has to live.
	const tracked = gitFiles(root).filter(
		(file) =>
			// This file lists the terms of its own negative control, so it cannot count as a use.
			file !== 'GLOSSARY.md' &&
			file !== 'scripts/docs-index.spec.ts' &&
			!/^(?:\.agents|\.claude|\.codex)\//.test(file) &&
			!/lock/.test(file),
	);
	const code = codeOf(
		root,
		tracked.filter((file) => /\.(?:ts|tsx|py|sql|ya?ml|json|json5|sh|toml)$|(?:^|\/)Dockerfile[^/]*$/.test(file)),
	);
	const docs = tracked.filter((file) => file.endsWith('.md')).map(read);
	const text = [...Object.values(code), ...docs].join('\n');
	const haystack = squash(text);

	/**
	 * The terms that no code, configuration or document uses. A term is known by its name or by the abbreviation in
	 * brackets (`Dead-letter queue (DLQ)`). A variant under 3 characters (`n`, `a` of `n/a`) would match any text, so a
	 * term with none left must occur as written.
	 */
	const deadTerms = (candidates: string[]) =>
		candidates.filter((term) => {
			const variants = term
				.replace(/\(([^)]*)\)/g, '/$1/')
				.split('/')
				.map(squash)
				.filter((variant) => variant.length >= 3);
			if (variants.length === 0) return !text.toLowerCase().includes(term.toLowerCase());
			return !variants.some((variant) => haystack.includes(variant));
		});

	it('has no dead term: each is used in code, configuration or the docs outside the glossary', () => {
		expect(deadTerms(terms)).toEqual([]);
	});

	it('reports a term that nothing uses, and one that is only a short word', () => {
		expect(deadTerms(['Zorblax frobnication', 'Natural key', 'Qzx (Wvj)', 'n/a', 'zz/yy'])).toEqual([
			'Zorblax frobnication',
			'Qzx (Wvj)',
			'zz/yy',
		]);
	});
});
