// The code of a file without its prose, so a guard that looks for an identifier cannot be satisfied by a comment.
// TypeScript is printed by the compiler with `removeComments`. Python goes through `py_code_text.py` (the `ast` module
// drops comments, and docstrings are removed from the tree). YAML, Dockerfiles, shell and TOML lose their full-line `#`
// comments. JSON, which has no comments, and every other file are returned as they are.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const TYPESCRIPT = /\.(?:ts|tsx|mts|cts)$/;
const HASH_COMMENTS = /(?:\.(?:ya?ml|sh|toml)|(?:^|\/)Dockerfile[^/]*)$/;

/** TypeScript source text without comments. Template and string literals stay: they are code. */
export function typescriptCode(path: string, text: string): string {
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
	return ts.createPrinter({ removeComments: true }).printFile(source);
}

/** Text without its full-line `#` comments (trailing comments after code stay: a guard needs no more than this). */
export function hashCommentsRemoved(text: string): string {
	return text
		.split('\n')
		.filter((line) => !line.trimStart().startsWith('#'))
		.join('\n');
}

/** The code of every Python file in `paths` (relative to `root`), in one interpreter run. */
export function pythonCode(root: string, paths: readonly string[]): Record<string, string> {
	if (paths.length === 0) return {};
	const run = spawnSync('python', [join(root, 'scripts/py_code_text.py'), ...paths], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
	});
	if (run.status !== 0) throw new Error(`py_code_text.py failed: ${run.stderr}`);
	return JSON.parse(run.stdout) as Record<string, string>;
}

/** The code of the files at `paths`, keyed by path. */
export function codeOf(root: string, paths: readonly string[]): Record<string, string> {
	const python = pythonCode(
		root,
		paths.filter((path) => path.endsWith('.py')),
	);
	return Object.fromEntries(
		paths.map((path) => {
			if (path.endsWith('.py')) return [path, python[path]!];
			const text = readFileSync(join(root, path), 'utf8');
			if (TYPESCRIPT.test(path)) return [path, typescriptCode(path, text)];
			if (HASH_COMMENTS.test(path)) return [path, hashCommentsRemoved(text)];
			return [path, text];
		}),
	);
}
