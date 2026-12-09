// What a file says in code, kept apart from what it says in strings and comments, so a guard that looks for a name
// cannot be satisfied by a log message, a constant or a comment (the design of teleward's `scripts/code-tokens.ts`,
// c2f904d). TypeScript goes through the compiler's syntax tree: identifiers and module specifiers are code, string
// literals are literals, comments are trivia and never reach either list. Python goes through `py_code_text.py` (the
// `ast` module: names, attributes, definitions and imports are code, string constants are literals). YAML, Dockerfiles,
// shell and TOML give their lines without `#` comments. JSON and every other file give their lines unchanged.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import ts from 'typescript';

export interface CodeTokens {
	/** TypeScript and Python: names and module specifiers. Other files: the lines, without `#` comments. */
	code: string[];
	/** String literals (TypeScript) and string constants that are not docstrings (Python). */
	literals: string[];
}

const TYPESCRIPT = new Set(['.ts', '.tsx', '.mts', '.cts']);

/** The tokens of TypeScript source text. */
export function typescriptTokens(path: string, text: string): CodeTokens {
	const source = ts.createSourceFile(
		path,
		text,
		ts.ScriptTarget.Latest,
		true,
		extname(path) === '.tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const tokens: CodeTokens = { code: [], literals: [] };
	const visit = (node: ts.Node): void => {
		if (ts.isIdentifier(node)) tokens.code.push(node.text);
		else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node)) {
			const specifier = ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent);
			(specifier ? tokens.code : tokens.literals).push(node.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return tokens;
}

/** The lines of a text without full-line and trailing ` #` comments (`#` inside a word, a URL or a JSON string stays). */
export function lineTokens(path: string, text: string): CodeTokens {
	const hashComments = extname(path) !== '.json';
	const code = text
		.split('\n')
		.map((line) => (hashComments ? line.replace(/(^|\s)#.*$/, '') : line).trimEnd())
		.filter((line) => line.trim() !== '');
	return { code, literals: [] };
}

/** The tokens of every Python file in `paths` (relative to `root`), in one interpreter run. */
export function pythonTokens(root: string, paths: readonly string[]): Record<string, CodeTokens> {
	if (paths.length === 0) return {};
	const run = spawnSync('python', [join(root, 'scripts/py_code_text.py'), ...paths], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	});
	if (run.status !== 0) throw new Error(`py_code_text.py failed: ${run.stderr}`);
	return JSON.parse(run.stdout) as Record<string, CodeTokens>;
}

/** The tokens of the files at `paths`, keyed by path. */
export function tokensOf(root: string, paths: readonly string[]): Record<string, CodeTokens> {
	const python = pythonTokens(
		root,
		paths.filter((path) => path.endsWith('.py')),
	);
	return Object.fromEntries(
		paths.map((path) => {
			if (path.endsWith('.py')) return [path, python[path]!];
			const text = readFileSync(join(root, path), 'utf8');
			return [path, TYPESCRIPT.has(extname(path)) ? typescriptTokens(path, text) : lineTokens(path, text)];
		}),
	);
}

/** A name a guard looks for: a string is an exact token (an identifier or a module specifier), a pattern is tried on each token. */
export type Needle = string | RegExp;

/** True when a token of `tokens.code` is the needle. */
export function hasToken(tokens: CodeTokens, needle: Needle): boolean {
	return typeof needle === 'string' ? tokens.code.includes(needle) : tokens.code.some((token) => needle.test(token));
}
