"""Print the code tokens of each given Python file as JSON {path: {"code": [...], "literals": [...]}}.

`scripts/code-tokens.ts` uses it so that `docs-index.spec.ts` matches names in code and never prose. `code` holds the
names the syntax tree uses (variables, attributes, definitions, imports, keyword arguments); `literals` holds the string
constants other than docstrings, kept apart because a log message or a constant is not use of a technology. Comments
never reach the tree. The standard library alone.
"""

import ast
import json
import sys
from pathlib import Path


def _docstring_ids(tree: ast.AST) -> set[int]:
	ids: set[int] = set()
	for node in ast.walk(tree):
		if not isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
			continue
		first = node.body[0] if node.body else None
		if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
			ids.add(id(first.value))
	return ids


def tokens(path: str) -> dict[str, list[str]]:
	tree = ast.parse(Path(path).read_text(encoding="utf-8"), filename=path)
	docstrings = _docstring_ids(tree)
	code: list[str] = []
	literals: list[str] = []
	for node in ast.walk(tree):
		if isinstance(node, ast.Name):
			code.append(node.id)
		elif isinstance(node, ast.Attribute):
			code.append(node.attr)
		elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
			code.append(node.name)
		elif isinstance(node, (ast.arg, ast.keyword)) and node.arg is not None:
			code.append(node.arg)
		elif isinstance(node, ast.alias):
			code.append(node.asname or node.name)
			code.append(node.name)
		elif isinstance(node, ast.ImportFrom) and node.module:
			code.append(node.module)
		elif isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings:
			literals.append(node.value)
	return {"code": code, "literals": literals}


if __name__ == "__main__":
	json.dump({path: tokens(path) for path in sys.argv[1:]}, sys.stdout)
