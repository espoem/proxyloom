"""The README renderer never invents numbers and replaces only its marked block."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

from .test_events import _event

SCRIPT = Path(__file__).parents[3] / "scripts" / "render_accuracy_table.py"


def load_script() -> ModuleType:
	spec = importlib.util.spec_from_file_location("render_accuracy_table", SCRIPT)
	assert spec is not None and spec.loader is not None
	module = importlib.util.module_from_spec(spec)
	sys.modules[spec.name] = module
	spec.loader.exec_module(module)
	return module


def test_no_result_is_explicit() -> None:
	module = load_script()
	assert module.latest_event(Path("/nonexistent/results.jsonl")) is None
	assert "No accuracy evaluation has run yet" in module.NO_RUN
	assert "n/a" in module.render(_event())


def test_render_shows_run_date_and_n_a() -> None:
	module = load_script()
	body = module.render(_event())
	assert "Run date: 2026-12-01" in body
	assert "| nrpzs | 0.0%" in body
	assert "| ema | n/a" in body
	assert "ÚZIS ČR" in body


def test_replace_section_preserves_the_rest() -> None:
	module = load_script()
	readme = f"before\n{module.START}\nold numbers\n{module.END}\nafter\n"
	assert module.replace_section(readme, "new text") == f"before\n{module.START}\n\nnew text\n{module.END}\nafter\n"
