import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasToken, lineTokens, tokensOf, typescriptTokens, type CodeTokens, type Needle } from './code-tokens.ts';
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
 * Every `where` needle must be a token of the code (identifiers and module specifiers of TypeScript and Python, never a
 * string literal or a comment) of at least one linked source file, and every `proof` needle a token of at least one
 * linked test; a string is an exact token, a pattern is tried on each token. In YAML, Dockerfiles, shell and JSON a
 * token is a line. `adr` must occur in the text of every linked ADR (a row with no ADR says "none" and has no `adr`).
 */
interface Rule {
	where: Needle[];
	proof: Needle[];
	adr?: RegExp;
}
const COVERAGE: Record<string, Rule> = {
	FastAPI: { where: ['FastAPI'], proof: ['TestClient'], adr: /FastAPI/ },
	Pydantic: { where: ['BaseModel'], proof: ['ValidationError'], adr: /Pydantic/ },
	'Apify Actor': {
		where: ['Actor', 'apify', /^FROM .*apify\/actor-node/],
		proof: ['runActor', 'verdict'],
		adr: /Apify/,
	},
	Crawlee: { where: ['CheerioCrawler'], proof: ['crawlSource'], adr: /Crawlee/ },
	'Rotating HTTP proxy': {
		where: ['computeGcraParameters', 'createRotatorProxyServer'],
		proof: ['createRotatorProxyServer', 'InMemoryRateLimitStore'],
		adr: /GCRA/,
	},
	'Event-driven': {
		where: ['put_events_checked', 'drain_outbox'],
		proof: ['_consume', 'put_events_checked'],
		adr: /outbox/i,
	},
	OpenTelemetry: {
		where: ['TracerProvider', 'startNodeSdk'],
		proof: ['startActorTelemetry', 'build_tracer_provider'],
		adr: /OpenTelemetry/,
	},
	'AWS Lambda': {
		where: ['handler', 'DockerImageFunction'],
		proof: ['parse_message', 'resourceCountIs'],
		adr: /Lambda/,
	},
	'AWS CDK': { where: ['Stack', 'App'], proof: ['Template', 'fromStack'], adr: /CDK/ },
	'EventBridge bridge': {
		where: ['forwardBusArn', 'targets', 'EventBus'],
		proof: ['forwardBusArn', 'rulesOf'],
		adr: /forwardBusArn/,
	},
	'Python normalizer': {
		where: ['upsert_provider', 'poll_once'],
		proof: ['poll_once', 'drain_outbox'],
		adr: /normalizer/i,
	},
	'Contracts package': {
		where: ['ProviderUpsertedEvent', 'providerUpsertedV1Schema'],
		proof: ['Draft202012Validator', 'providerUpsertedV1Schema'],
		adr: /contracts/i,
	},
	'zod/mini': { where: ['zod/mini'], proof: ['parseActorInput'], adr: /zod\/mini/ },
	Kubernetes: {
		where: [/^kind: Deployment\b/, /^kind: Service\b/, /^kind: NetworkPolicy\b/],
		proof: ['checkPolicies', /\bkind create cluster\b/],
		adr: /Kubernetes/,
	},
	Containers: {
		where: [/^FROM /, /^services:/],
		proof: [/\brun --rm\b/],
		adr: /image/i,
	},
	Monorepo: {
		where: [/"namedInputs"/, /^\s+- apps\/\*$/, /^\[tool\.uv\.workspace\]$/],
		// Tests that import across workspace packages: the TypeScript package name and the Python one.
		proof: ['@espoem/proxyloom-contracts', /^proxyloom_contracts\b/],
		adr: /Nx/,
	},
};
const rule = (technology: string) => Object.entries(COVERAGE).find(([key]) => technology.startsWith(key))?.[1];

// A test is a spec or a pytest file, a shell script that checks something (not one that builds), or the CI workflow.
const isTest = (path: string) =>
	/(?:\.spec\.ts|\.test\.ts|(?:^|\/)[a-z0-9-]*(?:check|smoke|validate|probe)[a-z0-9-]*\.sh|(?:^|\/)test_[a-z0-9_]+\.py|^\.github\/workflows\/ci\.yml)$/.test(
		path,
	);

/** What is missing from a row, given the tokens of the files it links. */
function coverageProblems(
	technology: string,
	wanted: Rule,
	where: string[],
	proof: string[],
	tokens: Record<string, CodeTokens>,
): string[] {
	const problems: string[] = [];
	for (const needle of wanted.where) {
		if (!where.some((href) => hasToken(tokens[href]!, needle)))
			problems.push(`${technology}: no linked file has ${needle}`);
	}
	for (const href of proof) if (!isTest(href)) problems.push(`${technology}: ${href} is not a test`);
	const tests = proof.filter((href) => isTest(href) && !href.startsWith('.github/'));
	for (const needle of wanted.proof) {
		if (!tests.some((href) => hasToken(tokens[href]!, needle)))
			problems.push(`${technology}: no linked test has ${needle}`);
	}
	return problems;
}

describe('the README coverage matrix', () => {
	const rows = tableRows(read('README.md'), 'Technology');
	// The proxyloom-owned entries of the must-have list in the spec, and what else the code is built on: Crawlee, CDK, the
	// bridge to teleward, the normalizer, the contracts package and zod/mini.
	const required = Object.keys(COVERAGE);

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
		const tokens = tokensOf(root, [
			...new Set(rows.flatMap(([, where, proof]) => [...linkTargets(where!), ...linkTargets(proof!)])),
		]);
		const problems = rows.flatMap(([technology, where, proof]) =>
			coverageProblems(technology!, rule(technology!)!, linkTargets(where!), linkTargets(proof!), tokens),
		);
		expect(problems).toEqual([]);
	});

	// The mutation a refactor makes without noticing: the technology is gone and a constant, a message or a comment is left.
	describe.each(Object.keys(COVERAGE))('%s', (name) => {
		const row = rows.find(([technology]) => technology!.startsWith(name))!;
		const where = linkTargets(row[1]!);
		const proof = linkTargets(row[2]!);
		const real = tokensOf(root, [...where, ...proof]);
		const wanted = COVERAGE[name]!;
		const needles = [...wanted.where, ...wanted.proof].map(String);
		const gutted = (replacement: CodeTokens): Record<string, CodeTokens> =>
			Object.fromEntries(Object.keys(real).map((href) => [href, replacement]));

		it('fails when every linked file is reduced to a string that names it', () => {
			const literals: CodeTokens = { code: [], literals: needles };
			expect(coverageProblems(name, wanted, where, proof, gutted(literals))).not.toEqual([]);
		});

		it('fails when every linked file is reduced to a comment (no tokens)', () => {
			expect(coverageProblems(name, wanted, where, proof, gutted({ code: [], literals: [] }))).not.toEqual([]);
		});

		it('passes on the real files', () => {
			expect(coverageProblems(name, wanted, where, proof, real)).toEqual([]);
		});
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
	const dir = mkdtempSync(join(tmpdir(), 'code-tokens-'));
	mkdirSync(join(dir, 'scripts'));
	writeFileSync(join(dir, 'scripts', 'py_code_text.py'), read('scripts/py_code_text.py'));
	const write = (name: string, text: string) => {
		writeFileSync(join(dir, name), text);
		return tokensOf(dir, [name])[name]!;
	};

	it('keeps TypeScript identifiers and module specifiers, and sets string literals and comments apart', () => {
		const tokens = typescriptTokens(
			'a.ts',
			"import { Actor } from 'apify';\n// GCRA here\n/* Foo */ const url = 'https://x'; // tail Bar\nconst note = `Zed`;\n",
		);
		expect(tokens.code).toEqual(expect.arrayContaining(['Actor', 'apify', 'url', 'note']));
		expect(tokens.literals).toEqual(['https://x', 'Zed']);
		expect([...tokens.code, ...tokens.literals].join(' ')).not.toMatch(/GCRA|Foo|Bar/);
	});

	it('keeps Python names and sets string constants apart; comments and docstrings are gone', () => {
		const tokens = write(
			'a.py',
			'"""FastAPI module."""\n\n# FastAPI comment\nfrom fastapi import FastAPI as App\n\ndef handler():\n\t"""FastAPI docstring."""\n\tNOTE = "TestClient"\n\treturn client.TestClient2\n',
		);
		expect(tokens.code).toEqual(
			expect.arrayContaining(['fastapi', 'FastAPI', 'App', 'handler', 'NOTE', 'TestClient2']),
		);
		expect(tokens.code).not.toContain('TestClient');
		expect(tokens.literals).toEqual(['TestClient']);
		expect([...tokens.code, ...tokens.literals].join(' ')).not.toContain('docstring');
	});

	it('drops hash comments of YAML, Dockerfiles and shell, but not a # inside a word', () => {
		expect(
			lineTokens('a.yaml', '# NetworkPolicy\nkind: Service\n  # NetworkPolicy\nurl: http://x/#frag # tail\n').code,
		).toEqual(['kind: Service', 'url: http://x/#frag']);
	});

	it('does not satisfy a rule from a comment or a string', () => {
		expect(hasToken(write('b.py', '# FastAPI\nx = "FastAPI"\n'), 'FastAPI')).toBe(false);
		expect(hasToken(write('c.py', 'from fastapi import FastAPI\napp = FastAPI()\n'), 'FastAPI')).toBe(true);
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

/** A test, a fixture or a seam: its words are not names in the source. */
const isTestFile = (file: string) =>
	/\.(?:spec|test)\.[cm]?tsx?$|(?:^|\/)tests?\/|(?:^|\/)test_[^/]+\.py$|(?:^|\/)conftest\.py$|\.seam\.|\/fixtures?\//.test(
		file,
	);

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

	// The names of the source files: identifiers and module specifiers of TypeScript and Python, and the lines of other
	// source and configuration (comments removed). Not tests, not JSON data, not string literals, not documents: a term
	// that only a test title, a message or a note spells is not a name in the code.
	const tracked = gitFiles(root).filter(
		(file) =>
			/\.(?:ts|tsx|py|sql|ya?ml|sh|toml)$|(?:^|\/)Dockerfile[^/]*$/.test(file) &&
			!isTestFile(file) &&
			!/^(?:\.agents|\.claude|\.codex)\//.test(file) &&
			!/lock/.test(file),
	);
	const names = new Set(
		Object.values(tokensOf(root, tracked))
			.flatMap((tokens) => tokens.code)
			.map(squash),
	);
	const nameList = [...names];
	const usedAsName = (variant: string) => nameList.some((name) => name.includes(variant));

	/**
	 * The terms that no source file uses as a name. A term is known by its name or by the abbreviation in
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
			if (variants.length === 0) return !nameList.some((name) => name === squash(term));
			return !variants.some(usedAsName);
		});

	it('has no dead term: each is a name in code or configuration, not only a word in a document', () => {
		expect(deadTerms(terms)).toEqual([]);
	});

	it('reports a term that no name spells, and a short word that is no name', () => {
		expect(deadTerms(['Zorblax frobnication', 'Natural key', 'Qzx (Wvj)', 'n/a', 'zz/yy'])).toEqual([
			'Zorblax frobnication',
			'Qzx (Wvj)',
			'n/a',
			'zz/yy',
		]);
	});
});
