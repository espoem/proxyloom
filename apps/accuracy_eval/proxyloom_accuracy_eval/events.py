"""Build, publish and record the accuracy.evaluated.v1 CloudEvent."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from proxyloom_accuracy_eval.ground_truth import DownloadedFile
from proxyloom_contracts.accuracy import (
	ACCURACY_EVALUATED_V1_TYPE,
	AccuracyEvaluatedData,
	AccuracyEvaluatedEvent,
	GroundTruthContentType,
	GroundTruthFile,
	GroundTruthFormat,
	SourceMetrics,
	accuracy_evaluated_dataschema,
)
from proxyloom_contracts.acknowledgement import EMA_ACKNOWLEDGEMENT, NRPZS_ACKNOWLEDGEMENT
from proxyloom_runtime.contracts import contracts_version as contracts_version
from proxyloom_runtime.eventbridge import put_events_checked

CLOUD_EVENT_SOURCE = "https://proxyloom/accuracy-eval"
EVENTBRIDGE_SOURCE = "cz.espoem.proxyloom.accuracy-eval"


def event_detail(event: AccuracyEvaluatedEvent) -> str:
	"""Serialize the event with explicit `n/a` nulls; only an unset `traceparent` stays absent.

	`model_dump_json(exclude_none=True)` would drop `completeness` and `within_run_window_share` when a
	denominator is zero, so a consumer could not tell n/a from a producer that forgot the field (ADR 0007).
	"""
	return event.model_dump_json(exclude={"traceparent": True} if event.traceparent is None else None)


def ground_truth_file(
	downloaded: DownloadedFile, format: GroundTruthFormat, content_type: GroundTruthContentType
) -> GroundTruthFile:
	"""Describe the exact bytes the metrics were computed against, with the Source's licence notice."""
	acknowledgement = NRPZS_ACKNOWLEDGEMENT if downloaded.source == "nrpzs" else EMA_ACKNOWLEDGEMENT
	return GroundTruthFile(
		source=downloaded.source,
		format=format,
		url=downloaded.url,
		retrieved_at=downloaded.retrieved_at,
		sha256=downloaded.sha256,
		size_bytes=downloaded.size_bytes,
		content_type=content_type,
		acknowledgement=acknowledgement,
	)


def build_evaluated_event(
	*,
	event_id: str,
	run_id: str,
	run_date: str,
	run_window_start: datetime,
	run_window_end: datetime,
	evaluated_at: datetime,
	sources: dict[str, SourceMetrics],
	files: dict[str, GroundTruthFile],
) -> AccuracyEvaluatedEvent:
	"""Construct and thereby validate the event against the published contract model."""
	return AccuracyEvaluatedEvent(
		id=event_id,
		source=CLOUD_EVENT_SOURCE,
		type=ACCURACY_EVALUATED_V1_TYPE,
		time=evaluated_at,
		dataschema=accuracy_evaluated_dataschema(contracts_version()),
		data=AccuracyEvaluatedData(
			run_id=run_id,
			run_date=run_date,
			run_window_start=run_window_start,
			run_window_end=run_window_end,
			evaluated_at=evaluated_at,
			sources=sources,
			ground_truth=files,
		),
	)


def publish(events: Any, event: AccuracyEvaluatedEvent, event_bus_name: str) -> None:
	"""Emit through PutEvents. DetailType is the CloudEvent type, as ADR 0002 requires."""
	put_events_checked(
		events,
		[
			{
				"Source": EVENTBRIDGE_SOURCE,
				"DetailType": str(event.type),
				"Detail": event_detail(event),
				"EventBusName": event_bus_name,
			}
		],
	)


def result_key(run_id: str) -> str:
	"""The S3 key of one evaluation: one object per run, under a prefix of its own (not the 30-day `raw/` one)."""
	return f"accuracy/{run_id}.json"


def store_result(s3: Any, bucket: str, event: AccuracyEvaluatedEvent) -> str:
	"""Write the event as one S3 object and return its key. A rerun of the same run overwrites the same object."""
	key = result_key(event.data.run_id)
	s3.put_object(Bucket=bucket, Key=key, Body=event_detail(event).encode("utf-8"), ContentType="application/json")
	return key


def store_not_evaluable(s3: Any, bucket: str, run_id: str, reason: str, at: datetime) -> str:
	"""Write `{evaluated: false, reason}` where the result would be, so an unscorable crawl is not a missing object."""
	key = result_key(run_id)
	body = {"run_id": run_id, "evaluated": False, "reason": reason, "at": at.isoformat()}
	s3.put_object(Bucket=bucket, Key=key, Body=json.dumps(body).encode("utf-8"), ContentType="application/json")
	return key


def append_result(path: Path, event: AccuracyEvaluatedEvent) -> None:
	"""Append one JSON line so scripts/evidence.ts can record the latest real result."""
	path.parent.mkdir(parents=True, exist_ok=True)
	with path.open("a", encoding="utf-8") as sink:
		sink.write(json.dumps(json.loads(event_detail(event)), ensure_ascii=False) + "\n")
