"""Print each given Python file as code only: no comments and no docstrings, as JSON {path: text}.

`scripts/code-text.ts` uses it so that `docs-index.spec.ts` matches identifiers in code and never in prose. The
standard library alone: `ast.unparse` drops every comment, and the docstrings are removed from the tree first.
"""

import ast
import json
import sys
from pathlib import Path


def strip_docstrings(tree: ast.AST) -> None:
	for node in ast.walk(tree):
		if not isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
			continue
		first = node.body[0] if node.body else None
		if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
			node.body = node.body[1:] or [ast.Pass()]


def code_text(path: str) -> str:
	tree = ast.parse(Path(path).read_text(encoding="utf-8"), filename=path)
	strip_docstrings(tree)
	return ast.unparse(tree)


if __name__ == "__main__":
	json.dump({path: code_text(path) for path in sys.argv[1:]}, sys.stdout)
