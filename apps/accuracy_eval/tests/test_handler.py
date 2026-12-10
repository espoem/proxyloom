"""The evaluator publishes once and treats the local append as best-effort."""

from __future__ import annotations

import io
import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from proxyloom_accuracy_eval import handler, nrpzs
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


def test_first_spool_is_closed_when_the_second_fetch_fails(monkeypatch: Any, tmp_path: Path) -> None:
	monkeypatch.setattr(handler, "read_providers", lambda _conn: iter(()))
	first = _fetch("http://fixture/nrpzs.csv", source="nrpzs", content_type="text/csv")

	def failing_fetch(url: str, *, source: str, **_kwargs: Any) -> DownloadedFile:
		if source == "nrpzs":
			return first
		raise RuntimeError("second fetch failed")

	with pytest.raises(RuntimeError, match="second fetch failed"):
		handler.evaluate(
			_settings(tmp_path / "out.jsonl"),
			object(),
			FakeEvents(),
			run_id="fixture-run",
			run_at=RUN_AT,
			fetch=failing_fetch,
		)
	assert first.stream.closed


def test_rejected_truth_rows_are_visible_in_the_event(monkeypatch: Any, tmp_path: Path) -> None:
	monkeypatch.setattr(handler, "read_providers", lambda _conn: iter(()))
	monkeypatch.setattr(handler, "read_medicines", lambda _conn: iter(()))
	header = ",".join(f'"{name}"' for name in nrpzs.REQUIRED_COLUMNS) + "\r\n"
	bad_rows = '"00000000","263864","X","T","C","12345","D","R"\r\n"22161872","P 1","X","T","C","12345","D","R"\r\n'

	def fetch(url: str, *, source: str, content_type: str, **_kwargs: Any) -> DownloadedFile:
		stream = (
			io.BytesIO((header + bad_rows).encode("utf-8"))
			if source == "nrpzs"
			else io.BytesIO((FIXTURES / "ema-medicines.xlsx").read_bytes())
		)
		return DownloadedFile(source, url, content_type, 1, "sha256:" + "a" * 64, RUN_AT, stream)

	result = handler.evaluate(
		_settings(tmp_path / "out.jsonl"), object(), FakeEvents(), run_id="fixture-run", run_at=RUN_AT, fetch=fetch
	)
	assert result.data.sources["nrpzs"].rejected_truth_rows == 2
	assert result.data.sources["ema"].rejected_truth_rows == 0
	detail = json.loads((tmp_path / "out.jsonl").read_text(encoding="utf-8"))
	assert detail["data"]["sources"]["nrpzs"]["rejected_truth_rows"] == 2


def test_lambda_handler_traces_flushes_and_returns_the_validated_event(monkeypatch: Any, tmp_path: Path) -> None:
	result_path = tmp_path / "out.jsonl"
	monkeypatch.setattr(handler, "get_settings", lambda: _settings(result_path))
	monkeypatch.setattr(handler, "read_providers", lambda _conn: iter(()))
	monkeypatch.setattr(handler, "read_medicines", lambda _conn: iter(()))
	real_evaluate = handler.evaluate

	def evaluate_with_fixture(
		settings: Any, conn: Any, events: Any, *, run_id: str, run_at: Any, **_kwargs: Any
	) -> Any:
		return real_evaluate(settings, conn, events, run_id=run_id, run_at=run_at, fetch=_fetch)

	monkeypatch.setattr(handler, "evaluate", evaluate_with_fixture)
	events = FakeEvents()
	monkeypatch.setattr(handler, "_events_client", lambda _settings: events)

	class Connection:
		closed = False

		def close(self) -> None:
			type(self).closed = True

	conn = Connection()
	monkeypatch.setattr(handler, "_connect", lambda _settings: conn)
	flushes: list[int] = []
	monkeypatch.setattr(handler.tracer_provider, "force_flush", lambda: flushes.append(1))

	class FakeTracer:
		def __init__(self) -> None:
			self.spans: list[str] = []

		@contextmanager
		def start_as_current_span(self, name: str, **_kwargs: Any) -> Iterator[None]:
			self.spans.append(name)
			yield

	tracer = FakeTracer()
	monkeypatch.setattr(handler, "tracer", tracer)

	payload = handler.handler({"run_id": "fixture-run", "run_at": RUN_AT.isoformat()})

	assert payload["id"] == "accuracy:fixture-run"
	assert payload["data"]["sources"]["ema"]["completeness"] == 0.0
	assert payload["data"]["sources"]["ema"]["freshness"]["within_run_window_share"] is None
	assert len(events.entries) == 1
	assert conn.closed
	assert flushes == [1]
	assert tracer.spans == ["evaluate accuracy"]


def test_run_at_must_be_an_rfc3339_aware_datetime() -> None:
	from pydantic import ValidationError

	from proxyloom_accuracy_eval.handler import EvaluationRequest

	with pytest.raises(ValidationError):
		EvaluationRequest.model_validate({"run_id": "r", "run_at": datetime(2026, 12, 1, 12, 0)})
	with pytest.raises(ValidationError):
		EvaluationRequest.model_validate({"run_id": "r", "run_at": "2026-12-01 12:00:00Z"})
	request = EvaluationRequest.model_validate({"run_id": "r", "run_at": "2026-12-01T12:00:00Z"})
	assert request.run_at is not None and request.run_at.utcoffset() is not None
