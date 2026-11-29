"""No published pattern may end in `$`: Python's `re` lets it match before a trailing newline."""

import json
from pathlib import Path
from typing import Any

import pytest

SCHEMA_DIR = Path(__file__).parent.parent / "schema"


def _patterns(node: Any, path: str = "") -> list[tuple[str, str]]:
	found: list[tuple[str, str]] = []
	if isinstance(node, dict):
		for key, value in node.items():
			if key == "pattern" and isinstance(value, str):
				found.append((path, value))
			else:
				found.extend(_patterns(value, f"{path}/{key}"))
	elif isinstance(node, list):
		for index, value in enumerate(node):
			found.extend(_patterns(value, f"{path}/{index}"))
	return found


@pytest.mark.parametrize("schema_file", sorted(SCHEMA_DIR.glob("*.json")), ids=lambda path: path.name)
def test_no_pattern_ends_in_a_dollar_anchor(schema_file: Path) -> None:
	patterns = _patterns(json.loads(schema_file.read_text(encoding="utf-8")))
	assert patterns, "the schema has no patterns, so this test checks nothing"
	assert [(path, pattern) for path, pattern in patterns if pattern.endswith("$")] == []
