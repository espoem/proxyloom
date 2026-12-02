"""The README renderer never invents numbers and replaces only its marked block."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

from proxyloom_accuracy_eval.events import event_detail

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
	assert "No accuracy evaluation has run yet" in module.NO_RUN_RESULT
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


def test_garbage_last_line_falls_back_to_the_last_valid_event(tmp_path: Path) -> None:
	module = load_script()
	path = tmp_path / "results.jsonl"
	line = event_detail(_event())
	path.write_text(line + '\n{"data": truncated\n', encoding="utf-8")
	event = module.latest_event(path)
	assert event is not None and event.data.run_id == "fixture-run"


def test_huge_integer_last_line_falls_back_to_the_last_valid_event(tmp_path: Path) -> None:
	module = load_script()
	path = tmp_path / "results.jsonl"
	line = event_detail(_event())
	payload = json.loads(line)
	payload["data"]["sources"]["nrpzs"]["completeness"] = 10**401
	path.write_text(line + "\n" + json.dumps(payload) + "\n", encoding="utf-8")
	event = module.latest_event(path)
	assert event is not None and event.data.run_id == "fixture-run"
	assert event.data.sources["nrpzs"].completeness == 0.0


def test_only_garbage_falls_back_to_no_run_text(tmp_path: Path, monkeypatch: Any, capsys: Any) -> None:
	module = load_script()
	path = tmp_path / "results.jsonl"
	path.write_text('{"data": truncated\n\nnot json at all\n', encoding="utf-8")
	assert module.latest_event(path) is None
	readme = tmp_path / "README.md"
	readme.write_text(f"before\n{module.START}\nstale numbers\n{module.END}\nafter\n", encoding="utf-8")
	monkeypatch.setattr("sys.argv", ["render_accuracy_table.py", "--event-file", str(path), "--readme", str(readme)])
	assert module.main() == 0
	assert "No accuracy evaluation has run yet" in capsys.readouterr().out
	assert "stale numbers" not in readme.read_text(encoding="utf-8")
