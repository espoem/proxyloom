"""The two-function deployment: stage the ground-truth files in S3, then evaluate against them (ADR 0013)."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from proxyloom_accuracy_eval import handler
from proxyloom_accuracy_eval.ground_truth import GroundTruthError
from proxyloom_accuracy_eval.settings import Settings
from proxyloom_accuracy_eval.staging import StagedFile, stage_ground_truth, staged_fetch
from proxyloom_contracts import AccuracyEvaluatedEvent

from .support import CSV_CONTENT_TYPE, FIXTURES, XLSX_CONTENT_TYPE, ground_truth_server
from .test_handler import FakeEvents

BUCKET = "proxyloom-test-raw-123456789012"
RUN_ID = "0b9c1f1e-5d62-4a62-9a3b-6a0f8f3f5d11"
FINISHED = {
	"specversion": "1.0",
	"id": f"crawl:{RUN_ID}",
	"source": "https://proxyloom/ingest",
	"type": "cz.espoem.proxyloom.crawl.finished.v1",
	"time": "2026-12-09T10:05:00Z",
	"datacontenttype": "application/json",
	"dataschema": "https://raw.githubusercontent.com/espoem/proxyloom/contracts-v0.2.0/packages/contracts/schema/crawl.finished.v1.json",
	"data": {
		"crawl_id": RUN_ID,
		"crawled_at": "2026-12-09T10:00:00Z",
		"finished_at": "2026-12-09T10:05:00Z",
		"providers_sent": 20,
		"medicines_sent": 1,
	},
}


class Body:
	def __init__(self, data: bytes) -> None:
		self.data = data

	def iter_chunks(self, chunk_size: int) -> Iterator[bytes]:
		for start in range(0, len(self.data), chunk_size):
			yield self.data[start : start + chunk_size]


class FakeS3:
	"""The few S3 calls the evaluator makes, kept in memory. The floci seam test runs the real ones."""

	def __init__(self) -> None:
		self.objects: dict[str, bytes] = {}
		self.fail_put = False

	def upload_fileobj(self, stream: Any, bucket: str, key: str, ExtraArgs: dict[str, str]) -> None:  # noqa: N803
		assert bucket == BUCKET
		self.objects[key] = stream.read()

	def get_object(self, Bucket: str, Key: str) -> dict[str, Any]:  # noqa: N803
		assert Bucket == BUCKET
		return {"Body": Body(self.objects[Key])}

	def put_object(self, Bucket: str, Key: str, Body: bytes, ContentType: str) -> None:  # noqa: N803
		assert Bucket == BUCKET
		if self.fail_put:
			raise RuntimeError("S3 refused")
		self.objects[Key] = Body


class FakeLambda:
	def __init__(self) -> None:
		self.calls: list[dict[str, Any]] = []

	def invoke(self, **kwargs: Any) -> dict[str, Any]:
		self.calls.append(kwargs)
		return {"StatusCode": 202}


def _settings(origin: str, **overrides: Any) -> Settings:
	return Settings(
		nrpzs_ground_truth_url=f"{origin}/nrpzs.csv",
		ema_ground_truth_url=f"{origin}/ema.xlsx",
		allow_loopback_http_for_tests=True,
		retry_attempts=1,
		result_bucket=BUCKET,
		evaluator_function_name="proxyloom-test-accuracy-eval",
		result_path=Path("/nonexistent-dir/never-written.jsonl"),
		**overrides,
	)


def test_staging_puts_the_exact_bytes_in_s3_and_keeps_the_official_url() -> None:
	s3 = FakeS3()
	with ground_truth_server() as origin:
		staged = stage_ground_truth(_settings(origin), s3, BUCKET, RUN_ID)
	assert set(staged) == {"nrpzs", "ema"}
	assert s3.objects[f"ground-truth/{RUN_ID}/nrpzs"] == (FIXTURES / "nrpzs-places.csv").read_bytes()
	assert s3.objects[f"ground-truth/{RUN_ID}/ema"] == (FIXTURES / "ema-medicines.xlsx").read_bytes()
	assert staged["nrpzs"].url.endswith("/nrpzs.csv")
	assert staged["nrpzs"].content_type == CSV_CONTENT_TYPE
	assert staged["ema"].content_type == XLSX_CONTENT_TYPE
	assert staged["nrpzs"].sha256 == "sha256:" + hashlib.sha256(s3.objects[f"ground-truth/{RUN_ID}/nrpzs"]).hexdigest()


def test_the_staged_fetch_returns_the_file_that_was_downloaded() -> None:
	s3 = FakeS3()
	with ground_truth_server() as origin:
		settings = _settings(origin)
		staged = stage_ground_truth(settings, s3, BUCKET, RUN_ID)
	fetched = staged_fetch(s3, BUCKET, staged)(
		str(settings.nrpzs_ground_truth_url), source="nrpzs", content_type=CSV_CONTENT_TYPE
	)
	assert fetched.stream.read() == (FIXTURES / "nrpzs-places.csv").read_bytes()
	assert (fetched.url, fetched.sha256, fetched.size_bytes) == (
		staged["nrpzs"].url,
		staged["nrpzs"].sha256,
		staged["nrpzs"].size_bytes,
	)
	assert fetched.retrieved_at == staged["nrpzs"].retrieved_at


@pytest.mark.parametrize("damage", ["changed bytes", "truncated", "other url", "other content type", "missing source"])
def test_a_staged_file_that_is_not_the_downloaded_one_is_refused(damage: str) -> None:
	s3 = FakeS3()
	with ground_truth_server() as origin:
		settings = _settings(origin)
		staged = stage_ground_truth(settings, s3, BUCKET, RUN_ID)
	url, content_type, key = str(settings.nrpzs_ground_truth_url), CSV_CONTENT_TYPE, f"ground-truth/{RUN_ID}/nrpzs"
	if damage == "changed bytes":
		s3.objects[key] = s3.objects[key].replace(b"a", b"b", 1)
	elif damage == "truncated":
		s3.objects[key] = s3.objects[key][:-1]
	elif damage == "other url":
		url = "https://example.com/nrpzs.csv"
	elif damage == "other content type":
		content_type = XLSX_CONTENT_TYPE
	else:
		staged = {"ema": staged["ema"]}
	with pytest.raises(GroundTruthError):
		staged_fetch(s3, BUCKET, staged)(url, source="nrpzs", content_type=content_type)


@pytest.mark.parametrize(
	"key", ["ground-truth/UPPER/nrpzs", "ground-truth/run/other", "raw/abc.json", "ground-truth/run/nrpzs\n"]
)
def test_a_staged_key_outside_the_staging_prefix_is_not_accepted(key: str) -> None:
	with pytest.raises(ValueError):
		StagedFile(
			source="nrpzs",
			key=key,
			url="https://example.com/x",
			content_type=CSV_CONTENT_TYPE,
			sha256="sha256:" + "a" * 64,
			size_bytes=1,
			retrieved_at=datetime(2026, 12, 9, tzinfo=UTC),
		)


def test_the_staging_function_stages_both_files_and_starts_the_evaluator_once(monkeypatch: pytest.MonkeyPatch) -> None:
	s3, lam = FakeS3(), FakeLambda()
	with ground_truth_server() as origin:
		monkeypatch.setattr(handler, "get_settings", lambda: _settings(origin))
		monkeypatch.setattr(handler, "_client", lambda service, _settings: {"s3": s3, "lambda": lam}[service])
		result = handler.stage_handler({"Records": [{"messageId": "m1", "body": json.dumps(FINISHED)}]})
	assert result == {"started": 1}
	[call] = lam.calls
	assert (call["FunctionName"], call["InvocationType"]) == ("proxyloom-test-accuracy-eval", "Event")
	request = handler.EvaluationRequest.model_validate_json(call["Payload"])
	assert request.run_id == RUN_ID
	assert request.run_at is None
	# The crawl's own window, not the evaluator's clock: the message may wait in the delay queue or be redelivered.
	assert request.window_start == datetime(2026, 12, 9, 10, 0, tzinfo=UTC)
	assert request.window_end == datetime(2026, 12, 9, 10, 5, tzinfo=UTC)
	assert request.staged is not None
	assert {entry.key for entry in request.staged.values()} == set(s3.objects)


def test_a_redelivered_message_asks_for_the_same_window_however_late_it_is(monkeypatch: pytest.MonkeyPatch) -> None:
	payloads = []
	for _attempt in range(2):
		s3, lam = FakeS3(), FakeLambda()
		with ground_truth_server() as origin:
			monkeypatch.setattr(handler, "get_settings", lambda origin=origin: _settings(origin))
			monkeypatch.setattr(
				handler, "_client", lambda service, _settings, s3=s3, lam=lam: {"s3": s3, "lambda": lam}[service]
			)
			handler.stage_handler({"Records": [{"messageId": "m1", "body": json.dumps(FINISHED)}]})
		request = handler.EvaluationRequest.model_validate_json(lam.calls[0]["Payload"])
		payloads.append((request.window_start, request.window_end))
	assert (
		payloads[0]
		== payloads[1]
		== (datetime(2026, 12, 9, 10, 0, tzinfo=UTC), datetime(2026, 12, 9, 10, 5, tzinfo=UTC))
	)


def test_a_crawl_that_delivered_nothing_is_marked_not_evaluable_and_stages_nothing(
	monkeypatch: pytest.MonkeyPatch,
) -> None:
	s3, lam = FakeS3(), FakeLambda()
	empty = {**FINISHED, "data": {**FINISHED["data"], "providers_sent": 0, "medicines_sent": 0}}  # type: ignore[dict-item]
	monkeypatch.setattr(handler, "get_settings", lambda: _settings("http://127.0.0.1:1"))
	monkeypatch.setattr(handler, "_client", lambda service, _settings: {"s3": s3, "lambda": lam}[service])
	result = handler.stage_handler({"Records": [{"messageId": "m1", "body": json.dumps(empty)}]})
	assert result == {"started": 0}
	assert lam.calls == []
	assert set(s3.objects) == {f"accuracy/{RUN_ID}.json"}
	assert json.loads(s3.objects[f"accuracy/{RUN_ID}.json"]) == {
		"run_id": RUN_ID,
		"evaluated": False,
		"reason": "the crawl delivered no records",
		"at": "2026-12-09T10:05:00+00:00",
	}


def test_the_evaluator_scores_freshness_against_the_crawl_window_not_its_own_clock(
	monkeypatch: pytest.MonkeyPatch,
) -> None:
	s3, events = FakeS3(), FakeEvents()
	with ground_truth_server() as origin:
		settings = _settings(origin)
		staged = stage_ground_truth(settings, s3, BUCKET, RUN_ID)
	monkeypatch.setattr(handler, "get_settings", lambda: settings)
	monkeypatch.setattr(handler, "read_providers", lambda _conn: iter(()))
	monkeypatch.setattr(handler, "read_medicines", lambda _conn: iter(()))
	monkeypatch.setattr(handler, "_connect", lambda _settings: type("C", (), {"close": lambda self: None})())
	monkeypatch.setattr(handler, "_client", lambda service, _settings: {"s3": s3, "events": events}[service])
	request = handler.EvaluationRequest(
		run_id=RUN_ID,
		staged=staged,
		window_start=datetime(2026, 12, 9, 10, 0, tzinfo=UTC),
		window_end=datetime(2026, 12, 9, 10, 5, tzinfo=UTC),
	)
	returned = handler.evaluate_handler(json.loads(request.model_dump_json(exclude_none=True)))
	assert returned["data"]["run_window_start"] == "2026-12-09T10:00:00Z"
	assert returned["data"]["run_window_end"] == "2026-12-09T10:05:00Z"


@pytest.mark.parametrize(
	"body",
	[
		"{",
		"{}",
		json.dumps({**FINISHED, "type": "cz.espoem.proxyloom.provider.upserted.v1"}),
		json.dumps({**FINISHED, "data": {**FINISHED["data"], "crawl_id": "../escape"}}),  # type: ignore[dict-item]
	],
)
def test_the_staging_function_refuses_a_message_that_is_not_a_crawl_finished_event(
	monkeypatch: pytest.MonkeyPatch, body: str
) -> None:
	s3, lam = FakeS3(), FakeLambda()
	monkeypatch.setattr(handler, "get_settings", lambda: _settings("http://127.0.0.1:1"))
	monkeypatch.setattr(handler, "_client", lambda service, _settings: {"s3": s3, "lambda": lam}[service])
	with pytest.raises(ValueError):
		handler.stage_handler({"Records": [{"messageId": "m1", "body": body}]})
	assert s3.objects == {} and lam.calls == []


def test_the_staging_function_needs_its_bucket_and_the_evaluator_name(monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(handler, "get_settings", lambda: Settings())
	with pytest.raises(ValueError, match="RESULT_BUCKET"):
		handler.stage_handler({"Records": []})


def _evaluate_with_staged_files(monkeypatch: pytest.MonkeyPatch, s3: FakeS3, events: FakeEvents) -> dict[str, Any]:
	with ground_truth_server() as origin:
		settings = _settings(origin)
		staged = stage_ground_truth(settings, s3, BUCKET, RUN_ID)
	monkeypatch.setattr(handler, "get_settings", lambda: settings)
	monkeypatch.setattr(handler, "read_providers", lambda _conn: iter(()))
	monkeypatch.setattr(handler, "read_medicines", lambda _conn: iter(()))

	class Connection:
		def close(self) -> None:
			return None

	monkeypatch.setattr(handler, "_connect", lambda _settings: Connection())
	monkeypatch.setattr(handler, "_client", lambda service, _settings: {"s3": s3, "events": events}[service])
	request = handler.EvaluationRequest(run_id=RUN_ID, staged=staged)
	return handler.evaluate_handler(json.loads(request.model_dump_json(exclude_none=True)))


def test_the_evaluator_stores_one_object_per_run_and_publishes_the_same_event(monkeypatch: pytest.MonkeyPatch) -> None:
	s3, events = FakeS3(), FakeEvents()
	returned = _evaluate_with_staged_files(monkeypatch, s3, events)
	stored = AccuracyEvaluatedEvent.model_validate_json(s3.objects[f"accuracy/{RUN_ID}.json"])
	assert stored.data.run_id == RUN_ID
	assert stored.id == f"accuracy:{RUN_ID}"
	assert json.loads(events.entries[0]["Detail"]) == json.loads(s3.objects[f"accuracy/{RUN_ID}.json"]) == returned
	# The file identity names the official URL, never an S3 object.
	assert stored.data.ground_truth["nrpzs"].url.unicode_string().endswith("/nrpzs.csv")


def test_a_failed_store_publishes_nothing_so_the_retry_starts_over(monkeypatch: pytest.MonkeyPatch) -> None:
	s3, events = FakeS3(), FakeEvents()
	s3.fail_put = True
	with pytest.raises(RuntimeError, match="S3 refused"):
		_evaluate_with_staged_files(monkeypatch, s3, events)
	assert events.entries == []


def test_the_evaluator_refuses_a_request_without_staged_files(monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(handler, "get_settings", lambda: _settings("http://127.0.0.1:1"))
	with pytest.raises(ValueError, match="staged"):
		handler.evaluate_handler({"run_id": RUN_ID})
