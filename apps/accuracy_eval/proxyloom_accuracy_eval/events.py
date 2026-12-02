"""Build, publish and record the accuracy.evaluated.v1 CloudEvent."""

from __future__ import annotations

import json
from datetime import datetime
from functools import cache
from importlib.metadata import version as installed_version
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
from proxyloom_runtime.eventbridge import put_events_checked

CLOUD_EVENT_SOURCE = "https://proxyloom/accuracy-eval"
EVENTBRIDGE_SOURCE = "cz.espoem.proxyloom.accuracy-eval"


@cache
def contracts_version() -> str:
	"""Version of the installed proxyloom-contracts package; the dataschema URL pins that release tag."""
	return installed_version("proxyloom-contracts")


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
				"Detail": event.model_dump_json(exclude_none=True),
				"EventBusName": event_bus_name,
			}
		],
	)


def append_result(path: Path, event: AccuracyEvaluatedEvent) -> None:
	"""Append one JSON line so scripts/render_accuracy_table.py can read the latest real result."""
	path.parent.mkdir(parents=True, exist_ok=True)
	with path.open("a", encoding="utf-8") as sink:
		sink.write(json.dumps(json.loads(event.model_dump_json(exclude_none=True)), ensure_ascii=False) + "\n")
