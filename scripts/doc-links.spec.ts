import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	brokenLinks,
	gitFiles,
	hasHtmlLink,
	headingAnchors,
	buildIndex,
	isRelativePath,
	linkTargets,
	markdown,
	markdownFiles,
} from './doc-links.ts';

const root = resolve(import.meta.dirname, '..');

describe('linkTargets', () => {
	it('finds inline links, images, reference definitions and autolinks', () => {
		const text = ['[a](docs/a.md) ![i](img/x.png)', '', '[ref]: docs/ref.md', '', '<https://example.com/x>'].join('\n');
		expect(linkTargets(text)).toEqual(expect.arrayContaining(['docs/a.md', 'img/x.png', 'https://example.com/x']));
	});

	it('ignores link-like text inside code', () => {
		expect(linkTargets('`[a](missing.md)`\n\n```\n[b](missing.md)\n```')).toEqual([]);
	});

	// Steps are the work `linkTargets` actually does: every invocation of a markdown-it inline rule (in the inline
	// tokenizer and in the silent scans `skipToken` makes while looking for a link label), every `skipToken` call
	// (that scan's inner loop, where rescanning the rest of the paragraph for each `[` would be quadratic), and
	// every `attrGet` the token walk in `linkTargets` makes (it calls `attrGet('href')`, and `attrGet('src')` when
	// that is absent, for each token it visits). Counting output tokens alone cannot see that work:
	// `'['.repeat(n)` parses to a constant 4 tokens however much scanning precedes it, so the unbalanced case is
	// kept and must show its step count scaling, not its token count. The sizes are small (hundreds of characters,
	// at most tens of thousands of steps) so this runs in milliseconds with no wall-clock timing: a linear scan
	// takes about 4 times the steps for 4 times the input, a quadratic one about 16 times.
	it('takes a linear number of inline-rule and walker steps: 4 times the input takes about 4 times the steps (deterministic, no wall clock)', () => {
		// The ruler's name for each rule function; three functions are named after what they tokenize, not the rule.
		const ruleNames: Record<string, string> = {
			backtick: 'backticks',
			strikethrough_tokenize: 'strikethrough',
			emphasis_tokenize: 'emphasis',
		};
		const originals = markdown.inline.ruler.getRules('').map((fn) => ({ name: ruleNames[fn.name] ?? fn.name, fn }));
		// Every token shares this prototype, and the parser itself never calls `attrGet` while parsing.
		const tokenPrototype = Object.getPrototypeOf(markdown.parse('x', {})[0]!) as {
			attrGet(name: string): string | null;
		};
		const countSteps = (input: string): { targets: string[]; steps: number } => {
			let steps = 0;
			const attrGet = vi.spyOn(tokenPrototype, 'attrGet');
			const skipToken = markdown.inline.skipToken.bind(markdown.inline);
			try {
				for (const { name, fn } of originals) {
					markdown.inline.ruler.at(name, (state, silent) => {
						steps += 1;
						return fn(state, silent);
					});
				}
				markdown.inline.skipToken = (state) => {
					steps += 1;
					skipToken(state);
				};
				const targets = linkTargets(input);
				return { targets, steps: steps + attrGet.mock.calls.length };
			} finally {
				attrGet.mockRestore();
				markdown.inline.skipToken = skipToken;
				for (const { name, fn } of originals) markdown.inline.ruler.at(name, fn);
			}
		};
		for (const { input, small, large, expected } of [
			{
				input: (n: number) => '[a](b.md) and text\n\n'.repeat(n),
				small: 50,
				large: 200,
				expected: (n: number) => Array.from({ length: n }, () => 'b.md'),
			},
			{ input: (n: number) => '['.repeat(n), small: 100, large: 400, expected: () => [] as string[] },
		]) {
			const atSmall = countSteps(input(small));
			const atLarge = countSteps(input(large));
			expect(atSmall.targets).toEqual(expected(small));
			expect(atLarge.targets).toEqual(expected(large));
			// Not a constant: even the small input already takes hundreds of steps (thousands for the brackets).
			expect(atSmall.steps).toBeGreaterThan(100);
			const ratio = atLarge.steps / atSmall.steps;
			expect(ratio).toBeGreaterThan(3);
			expect(ratio).toBeLessThan(6);
		}
	});
});

describe('headingAnchors', () => {
	it('gives the anchors GitHub gives, with a suffix for a repeated heading', () => {
		const text = '# Title\n\n## Where it works\n\n## `code` and *emphasis*\n\n## Where it works\n';
		expect([...headingAnchors(text)]).toEqual(['title', 'where-it-works', 'code-and-emphasis', 'where-it-works-1']);
	});
});

describe('isRelativePath', () => {
	it.each(['https://x.test/a', 'mailto:a@b.test', '//cdn.test/x', ''])('skips %j', (href) => {
		expect(isRelativePath(href)).toBe(false);
	});
	it.each(['a.md', './a.md', '../a.md#top', 'docs/a%20b.md', '#anchor'])('checks %j', (href) => {
		expect(isRelativePath(href)).toBe(true);
	});
});

describe('brokenLinks', () => {
	const dir = mkdtempSync(join(tmpdir(), 'doc-links-'));
	mkdirSync(join(dir, 'docs'));
	writeFileSync(join(dir, 'docs', 'real.md'), '# Real\n\n## Second part\n');
	const index = buildIndex(['docs/real.md', 'docs/page.md', 'docs/bad.md', 'docs/anchors.md', 'docs/cased.md']);
	const check = (name: string, text: string) => {
		writeFileSync(join(dir, 'docs', name), text);
		return brokenLinks(dir, `docs/${name}`, index);
	};

	it('reports only the targets that are not in the index, resolved from the linking file', () => {
		const broken = check(
			'page.md',
			'[ok](real.md) [up](../docs/real.md) [dir](../docs) [gone](missing.md) [web](https://x.test/y)\n',
		);
		expect(broken).toEqual([{ file: 'docs/page.md', href: 'missing.md', reason: 'missing' }]);
	});

	it('is case-sensitive, as the git index is: a wrong-case link is broken even where the file system would find it', () => {
		expect(check('cased.md', '[a](Real.md) [b](../DOCS/real.md) [c](real.md)\n').map(({ href }) => href)).toEqual([
			'Real.md',
			'../DOCS/real.md',
		]);
	});

	it('does not find a file that is not in the index (ignored or untracked)', () => {
		writeFileSync(join(dir, 'docs', 'ignored.md'), '# x\n');
		expect(check('page.md', '[a](ignored.md)\n')).toHaveLength(1);
	});

	it('checks the fragment against the headings of the target and of the file itself', () => {
		const broken = check(
			'anchors.md',
			'# Mine\n\n[ok](real.md#second-part) [self](#mine) [bad](real.md#nope) [selfbad](#nope) [top](real.md)\n',
		);
		expect(broken).toEqual([
			{ file: 'docs/anchors.md', href: 'real.md#nope', reason: 'no such heading' },
			{ file: 'docs/anchors.md', href: '#nope', reason: 'no such heading' },
		]);
	});

	it('fails a document with a raw HTML link instead of skipping it', () => {
		expect(check('bad.md', '<a href="nope.md">x</a>\n\n<img src="gone.png">\n')).toEqual([
			{ file: 'docs/bad.md', href: '<a href> or <img src>', reason: 'raw HTML link, not checked' },
		]);
		expect(hasHtmlLink('<details><summary>x</summary></details>\n\n`<a href="x">`\n')).toBe(false);
	});

	it('reports a link with a malformed percent escape as broken instead of throwing', () => {
		expect(check('bad.md', '[a](100%.md) [b](%E0%A4%A.md)\n')).toHaveLength(2);
	});
});

describe('the repository documentation', () => {
	const paths = gitFiles(root);
	const index = buildIndex(paths);

	it('has no broken relative link or anchor (README coverage matrix, ADRs, runbooks, glossary)', () => {
		const files = markdownFiles(paths);
		expect(files).toContain('README.md');
		expect(files.flatMap((file) => brokenLinks(root, file, index))).toEqual([]);
	});
});
