import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	brokenLinks,
	gitFiles,
	hasHtmlLink,
	headingAnchors,
	buildIndex,
	isRelativePath,
	linkTargets,
	markdownFiles,
} from './doc-links.ts';

const root = resolve(import.meta.dirname, '..');

/** The time of one run of `scan` on `input`. */
const timed = (scan: (input: string) => void, input: string) => {
	const started = performance.now();
	scan(input);
	return performance.now() - started;
};
/**
 * How much longer `scan` takes for 4 times the input: about 4 when linear, about 16 when quadratic. The two sizes run
 * in turn and each keeps its fastest of nine runs, so load from parallel test workers slows both alike instead of
 * landing on one of them.
 */
const growth = (scan: (input: string) => void, make: (size: number) => string, small = 25_000) => {
	const smallInput = make(small);
	const largeInput = make(small * 4);
	let fastestSmall = Infinity;
	let fastestLarge = Infinity;
	for (let run = 0; run < 9; run += 1) {
		fastestSmall = Math.min(fastestSmall, timed(scan, smallInput));
		fastestLarge = Math.min(fastestLarge, timed(scan, largeInput));
	}
	return fastestLarge / fastestSmall;
};
/** `linkTargets` plus a moderate quadratic cost: one pass over half the input for each character. */
function withQuadraticCost(input: string): void {
	linkTargets(input);
	let sink = 0;
	for (let i = 0; i < input.length; i += 1) for (let j = 0; j < input.length / 2; j += 1) sink += j;
	if (sink < 0) throw new Error('unreachable');
}

describe('linkTargets', () => {
	it('finds inline links, images, reference definitions and autolinks', () => {
		const text = ['[a](docs/a.md) ![i](img/x.png)', '', '[ref]: docs/ref.md', '', '<https://example.com/x>'].join('\n');
		expect(linkTargets(text)).toEqual(expect.arrayContaining(['docs/a.md', 'img/x.png', 'https://example.com/x']));
	});

	it('ignores link-like text inside code', () => {
		expect(linkTargets('`[a](missing.md)`\n\n```\n[b](missing.md)\n```')).toEqual([]);
	});

	it('costs linear time: 4 times the unbalanced brackets take well under 16 times as long', () => {
		// No wall-clock bound: only the growth. Linear is about 4 and the limit is 7, so a scan that gains a quadratic
		// part (see the next test) fails it.
		expect(growth(linkTargets, (size) => '['.repeat(size))).toBeLessThan(7);
		expect(growth(linkTargets, (size) => '[a](b '.repeat(size / 6))).toBeLessThan(7);
	}, 60_000);

	it('would notice a quadratic slowdown: the same check fails for a scan that has one', () => {
		// The quadratic part is what the check can see once it costs about as much as the parse itself; here it costs
		// several times more (a smaller input and a heavy pass), so the ratio is near 16 on any machine.
		expect(growth(withQuadraticCost, (size) => '['.repeat(size), 10_000)).toBeGreaterThan(7);
	}, 60_000);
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
