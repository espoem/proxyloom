"""The emitted event validates against the contract, and PutEvents uses DetailType = CloudEvent type."""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from proxyloom_accuracy_eval import metrics
from proxyloom_accuracy_eval.events import (
	EVENTBRIDGE_SOURCE,
	append_result,
	build_evaluated_event,
	event_detail,
	ground_truth_file,
	publish,
)
from proxyloom_accuracy_eval.fields import FieldSpec
from proxyloom_accuracy_eval.ground_truth import CSV_CONTENT_TYPE, XLSX_CONTENT_TYPE, DownloadedFile
from proxyloom_accuracy_eval.normalization import text_casefold
from proxyloom_contracts.accuracy import ACCURACY_EVALUATED_V1_TYPE, AccuracyEvaluatedEvent

RUN_AT = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


def _downloaded(source: str, content_type: str) -> DownloadedFile:
	return DownloadedFile(
		source=source,
		url="https://example.invalid/report",
		content_type=content_type,
		size_bytes=12,
		sha256="sha256:" + "a" * 64,
		retrieved_at=RUN_AT - timedelta(minutes=5),
		stream=io.BytesIO(b"example bytes"),
	)


def _event() -> AccuracyEvaluatedEvent:
	source_metrics = metrics.compute_metrics(
		source="nrpzs",
		ground_truth=[("nrpzs:A:A1", {"name": "Nemocnice"})],
		stored=[],
		fields=(FieldSpec("name", "name", "name", text_casefold),),
		run_at=RUN_AT,
		window_start=RUN_AT - timedelta(hours=1),
		window_end=RUN_AT,
	)
	ema_metrics = metrics.compute_metrics(
		source="ema",
		ground_truth=[],
		stored=[],
		fields=(FieldSpec("name", "Name of medicine", "name", text_casefold),),
		run_at=RUN_AT,
		window_start=RUN_AT - timedelta(hours=1),
		window_end=RUN_AT,
	)
	return build_evaluated_event(
		event_id="accuracy:fixture-run",
		run_id="fixture-run",
		run_date="2026-12-01",
		run_window_start=RUN_AT - timedelta(hours=1),
		run_window_end=RUN_AT,
		evaluated_at=RUN_AT,
		sources={"nrpzs": source_metrics, "ema": ema_metrics},
		files={
			"nrpzs": ground_truth_file(_downloaded("nrpzs", CSV_CONTENT_TYPE), "nrpzs-csv", CSV_CONTENT_TYPE),
			"ema": ground_truth_file(_downloaded("ema", XLSX_CONTENT_TYPE), "ema-xlsx", XLSX_CONTENT_TYPE),
		},
	)


def test_event_carries_run_metrics_file_identity_and_licence() -> None:
	event = _event()
	assert event.type == ACCURACY_EVALUATED_V1_TYPE
	assert event.data.run_id == "fixture-run"
	assert event.data.sources["nrpzs"].completeness == 0.0
	assert event.data.sources["ema"].completeness is None
	assert event.data.ground_truth["nrpzs"].acknowledgement.credited_to == "ÚZIS ČR"
	assert event.data.ground_truth["ema"].acknowledgement.source == "ema"
	assert event.data.ground_truth["nrpzs"].sha256.startswith("sha256:")


class FakeEvents:
	def __init__(self) -> None:
		self.entries: list[dict[str, Any]] = []

	def put_events(self, Entries: list[dict[str, Any]]) -> dict[str, Any]:  # noqa: N803
		self.entries.extend(Entries)
		return {"FailedEntryCount": 0}


def test_put_events_uses_the_versioned_type_as_detail_type() -> None:
	client = FakeEvents()
	publish(client, _event(), "default")
	assert len(client.entries) == 1
	entry = client.entries[0]
	assert entry["Source"] == EVENTBRIDGE_SOURCE
	assert entry["DetailType"] == ACCURACY_EVALUATED_V1_TYPE
	payload = json.loads(entry["Detail"])
	assert payload["type"] == entry["DetailType"]
	# n/a is an explicit null on both sides, never an absent key.
	assert payload["data"]["sources"]["ema"]["completeness"] is None
	assert payload["data"]["sources"]["ema"]["freshness"]["within_run_window_share"] is None
	assert payload["data"]["sources"]["nrpzs"]["completeness"] == 0.0
	assert "traceparent" not in payload
	AccuracyEvaluatedEvent.model_validate(payload)


def test_append_result_writes_one_json_line(tmp_path: Path) -> None:
	path = tmp_path / "nested" / "results.jsonl"
	event = _event()
	append_result(path, event)
	append_result(path, event)
	lines = path.read_text(encoding="utf-8").splitlines()
	assert len(lines) == 2
	appended = json.loads(lines[-1])
	assert appended["data"]["sources"]["ema"]["completeness"] is None
	assert appended["data"]["sources"]["ema"]["freshness"]["within_run_window_share"] is None
	assert "traceparent" not in appended
	assert AccuracyEvaluatedEvent.model_validate(appended).data.run_date == "2026-12-01"


def test_event_detail_keeps_nulls_but_drops_unset_traceparent() -> None:
	event = _event()
	payload = json.loads(event_detail(event))
	assert payload["data"]["sources"]["ema"]["completeness"] is None
	assert payload["data"]["sources"]["nrpzs"]["freshness"]["within_run_window_share"] is None
	assert "traceparent" not in payload
	with_traceparent = event.model_copy(
		update={"traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"}
	)
	assert json.loads(event_detail(with_traceparent))["traceparent"] == with_traceparent.traceparent
