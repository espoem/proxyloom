// A copy of scripts/doc-links.ts of the teleward repository at commit c2f904d (espoem/teleward), unchanged except the
// exported parser instance below; see ADR 0011.
// Checks that every relative Markdown link points at a file or directory the repository holds, and that a `#fragment`
// names a heading of the target. Offline by design: absolute URLs are never fetched.
// A path is matched against `git ls-files` (tracked files plus new files that are not ignored), not the file system,
// so a link with the wrong letter case fails on macOS as it does on Linux, and a link to an ignored or missing file
// fails. A new file that is not yet added passes; on CI every file is tracked, so the check there is exact.
// Raw HTML (`<a href>`, `<img src>`) is not parsed: a document that uses it fails with its own reason, so no link
// goes unchecked unseen.
// `node scripts/doc-links.ts` exits 1 and prints each broken link.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import GithubSlugger from 'github-slugger';
import MarkdownIt from 'markdown-it';

export interface BrokenLink {
	file: string;
	href: string;
	reason: 'missing' | 'no such heading' | 'raw HTML link, not checked';
}

export interface RepoIndex {
	files: ReadonlySet<string>;
	directories: ReadonlySet<string>;
}

/**
 * The parser `linkTargets` and `headingAnchors` use. Exported so the complexity test in `doc-links.spec.ts` can
 * instrument this instance's inline rules — the steps `linkTargets` actually performs — instead of a second parser.
 */
export const markdown = new MarkdownIt();
/** The same parser with raw HTML on, to find the HTML links the other one drops. */
const markdownWithHtml = new MarkdownIt({ html: true });
type Tokens = ReturnType<typeof markdown.parse>;

/** Every link target in one Markdown text, from inline links, images and reference definitions. */
export function linkTargets(text: string): string[] {
	const targets: string[] = [];
	const visit = (tokens: Tokens) => {
		for (const token of tokens) {
			const href = token.attrGet('href') ?? token.attrGet('src');
			if (typeof href === 'string') targets.push(href);
			if (token.children) visit(token.children);
		}
	};
	visit(markdown.parse(text, {}));
	return targets;
}

/** True when the text has raw HTML with an `href` or `src` attribute outside code. */
export function hasHtmlLink(text: string): boolean {
	const visit = (tokens: Tokens): boolean =>
		tokens.some(
			(token) =>
				((token.type === 'html_block' || token.type === 'html_inline') && /\s(href|src)\s*=/i.test(token.content)) ||
				visit(token.children ?? []),
		);
	return visit(markdownWithHtml.parse(text, {}));
}

/** The anchors GitHub gives the headings of a Markdown text (`## A b` is `a-b`, a repeated one gets `-1`). */
export function headingAnchors(text: string): Set<string> {
	const slugger = new GithubSlugger();
	const tokens = markdown.parse(text, {});
	const anchors = new Set<string>();
	tokens.forEach((token, at) => {
		if (token.type !== 'heading_open') return;
		const inline = tokens[at + 1];
		const plain = (inline?.children ?? [])
			.map((child) => (child.type === 'code_inline' || child.type === 'text' ? child.content : ''))
			.join('');
		anchors.add(slugger.slug(plain));
	});
	return anchors;
}

/** A target that names a path in the repository: not a URL, not a mail link. A bare `#anchor` names its own file. */
export function isRelativePath(href: string): boolean {
	return !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//') && href !== '';
}

/** The index of a list of repository-relative file paths. */
export function buildIndex(paths: readonly string[]): RepoIndex {
	const directories = new Set<string>(['']);
	for (const path of paths) {
		for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
	}
	return { files: new Set(paths), directories };
}

/** The tracked files and the new, not-ignored ones, from git. */
export function gitFiles(root: string): string[] {
	return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: root,
		encoding: 'utf8',
	})
		.split('\0')
		.filter((path) => path !== '' && existsSync(join(root, path)));
}

/** The path with its percent escapes decoded, or undefined when they are malformed (`100%.md`): that link is broken. */
function decodePath(path: string): string | undefined {
	try {
		return decodeURIComponent(path);
	} catch {
		return undefined;
	}
}

/** The relative links of `file` (a path under `root`) whose target or heading does not exist. */
export function brokenLinks(root: string, file: string, index: RepoIndex): BrokenLink[] {
	const text = readFileSync(join(root, file), 'utf8');
	const own = headingAnchors(text);
	const anchorsOf = new Map<string, Set<string>>();
	const broken: BrokenLink[] = hasHtmlLink(text)
		? [{ file, href: '<a href> or <img src>', reason: 'raw HTML link, not checked' }]
		: [];
	for (const href of linkTargets(text).filter(isRelativePath)) {
		const [rawPath = '', ...rest] = href.split('#');
		const fragment = rest.join('#');
		const path = decodePath(rawPath.split('?', 1)[0]!);
		if (path === undefined) {
			broken.push({ file, href, reason: 'missing' });
			continue;
		}
		const target = path === '' ? file : posix.normalize(posix.join(dirname(file), path)).replace(/\/$/, '');
		const isFile = index.files.has(target);
		if (!isFile && !index.directories.has(target)) {
			broken.push({ file, href, reason: 'missing' });
			continue;
		}
		if (fragment === '' || !isFile || !target.endsWith('.md')) continue;
		const anchors =
			target === file
				? own
				: (anchorsOf.get(target) ??
					anchorsOf.set(target, headingAnchors(readFileSync(join(root, target), 'utf8'))).get(target)!);
		if (!anchors.has(decodePath(fragment) ?? fragment)) broken.push({ file, href, reason: 'no such heading' });
	}
	return broken;
}

/** The Markdown files that are ours to check: vendored agent skills belong to third parties. */
export function markdownFiles(paths: readonly string[]): string[] {
	return paths.filter((file) => file.endsWith('.md') && !/^\.(agents|claude|codex)\//.test(file));
}

if (process.argv[1]?.endsWith('doc-links.ts')) {
	const root = join(import.meta.dirname, '..');
	const paths = gitFiles(root);
	const index = buildIndex(paths);
	const files = markdownFiles(paths);
	const broken = files.flatMap((file) => brokenLinks(root, file, index));
	for (const { file, href, reason } of broken) console.error(`${file}: ${reason}: ${href}`);
	if (broken.length > 0) process.exitCode = 1;
	else console.log(`all relative links and anchors in ${files.length} Markdown files resolve`);
}
