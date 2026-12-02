"""The evaluator publishes once and treats the local append as best-effort."""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from proxyloom_accuracy_eval import handler
from proxyloom_accuracy_eval.ground_truth import DownloadedFile
from proxyloom_accuracy_eval.settings import Settings

RUN_AT = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
FIXTURES = Path(__file__).parent / "fixtures"


class FakeEvents:
	def __init__(self) -> None:
		self.entries: list[dict[str, Any]] = []

	def put_events(self, Entries: list[dict[str, Any]]) -> dict[str, Any]:  # noqa: N803
		self.entries.extend(Entries)
		return {"FailedEntryCount": 0}


def _fetch(url: str, *, source: str, content_type: str, **_kwargs: Any) -> DownloadedFile:
	name = "nrpzs-places.csv" if source == "nrpzs" else "ema-medicines.xlsx"
	return DownloadedFile(
		source=source,
		url=url,
		content_type=content_type,
		size_bytes=1,
		sha256="sha256:" + "a" * 64,
		retrieved_at=RUN_AT,
		stream=io.BytesIO((FIXTURES / name).read_bytes()),
	)


def _settings(result_path: Path) -> Settings:
	return Settings(
		database_url="postgresql://proxyloom:proxyloom@localhost:5432/proxyloom",
		result_path=result_path,
		aws_endpoint_url="http://127.0.0.1:4566",
		retry_attempts=1,
	)


def _evaluate(monkeypatch: Any, result_path: Path) -> tuple[Any, FakeEvents]:
	monkeypatch.setattr(handler, "read_providers", lambda _conn: iter(()))
	monkeypatch.setattr(handler, "read_medicines", lambda _conn: iter(()))
	events = FakeEvents()
	result = handler.evaluate(
		_settings(result_path), object(), events, run_id="fixture-run", run_at=RUN_AT, fetch=_fetch
	)
	return result, events


def test_append_failure_still_publishes_exactly_once_and_returns_the_event(monkeypatch: Any, tmp_path: Path) -> None:
	blocked = tmp_path / "blocked"
	blocked.write_text("a file, not a directory", encoding="utf-8")
	result_path = blocked / "nested" / "accuracy.evaluated.v1.jsonl"

	result, events = _evaluate(monkeypatch, result_path)

	assert result.data.run_id == "fixture-run"
	assert len(events.entries) == 1
	payload = json.loads(events.entries[0]["Detail"])
	assert payload["id"] == "accuracy:fixture-run"
	assert not result_path.exists()


def test_successful_append_also_publishes_exactly_once(monkeypatch: Any, tmp_path: Path) -> None:
	result_path = tmp_path / "accuracy.evaluated.v1.jsonl"
	result, events = _evaluate(monkeypatch, result_path)

	assert result.data.run_id == "fixture-run"
	assert len(events.entries) == 1
	assert len(result_path.read_text(encoding="utf-8").splitlines()) == 1


def test_run_at_must_be_an_rfc3339_aware_datetime() -> None:
	from pydantic import ValidationError

	from proxyloom_accuracy_eval.handler import EvaluationRequest

	with pytest.raises(ValidationError):
		EvaluationRequest.model_validate({"run_id": "r", "run_at": datetime(2026, 12, 1, 12, 0)})
	with pytest.raises(ValidationError):
		EvaluationRequest.model_validate({"run_id": "r", "run_at": "2026-12-01 12:00:00Z"})
	request = EvaluationRequest.model_validate({"run_id": "r", "run_at": "2026-12-01T12:00:00Z"})
	assert request.run_at is not None and request.run_at.utcoffset() is not None
