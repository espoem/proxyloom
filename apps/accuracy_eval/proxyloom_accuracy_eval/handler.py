"""Entry point: compare the normalized state with both official files and emit accuracy.evaluated.v1."""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import boto3  # type: ignore[import-untyped]
import structlog
from pydantic import BaseModel, Field

from proxyloom_accuracy_eval import ema, metrics, nrpzs
from proxyloom_accuracy_eval.events import (
	append_result,
	build_evaluated_event,
	event_detail,
	ground_truth_file,
	publish,
)
from proxyloom_accuracy_eval.fields import EMA_FIELDS, NRPZS_FIELDS
from proxyloom_accuracy_eval.ground_truth import (
	CSV_CONTENT_TYPE,
	XLSX_CONTENT_TYPE,
	DownloadedFile,
	download,
)
from proxyloom_accuracy_eval.settings import Settings, get_settings
from proxyloom_accuracy_eval.store import read_medicines, read_providers
from proxyloom_contracts.accuracy import AccuracyEvaluatedEvent, Rfc3339DateTime
from proxyloom_runtime.db import connect
from proxyloom_runtime.telemetry import build_tracer_provider

logger = structlog.get_logger("proxyloom.accuracy_eval")
tracer_provider = build_tracer_provider("proxyloom-accuracy-eval")
tracer = tracer_provider.get_tracer("proxyloom.accuracy_eval")

Fetch = Callable[..., DownloadedFile]


class EvaluationRequest(BaseModel):
	"""The Lambda input: one run to evaluate. ``run_at`` is injectable so a seam test is deterministic."""

	model_config = {"extra": "forbid"}

	run_id: str = Field(min_length=1, max_length=63, pattern=r"^[a-z0-9][a-z0-9-]*$")
	run_at: Rfc3339DateTime | None = Field(
		default=None, description="Override the evaluation time (RFC 3339 with offset)."
	)


def _events_client(settings: Settings) -> Any:
	kwargs: dict[str, Any] = {"region_name": settings.aws_region}
	if settings.aws_endpoint_url:
		kwargs["endpoint_url"] = settings.aws_endpoint_url
	return boto3.client("events", **kwargs)


def evaluate(
	settings: Settings,
	conn: Any,
	events: Any,
	*,
	run_id: str,
	run_at: datetime,
	fetch: Fetch = download,
) -> AccuracyEvaluatedEvent:
	"""Fetch both ground-truth files, compute all metrics, publish the event and record it locally."""
	EvaluationRequest(run_id=run_id, run_at=run_at)
	observed_at = run_at.astimezone(UTC)
	window_start = observed_at - timedelta(minutes=settings.run_window_minutes)
	window_end = observed_at

	common = {
		"max_bytes": settings.max_download_bytes,
		"timeout_seconds": settings.download_timeout_seconds,
		"attempts": settings.retry_attempts,
	}
	nrpzs_file = fetch(str(settings.nrpzs_ground_truth_url), source="nrpzs", content_type=CSV_CONTENT_TYPE, **common)
	try:
		ema_file = fetch(str(settings.ema_ground_truth_url), source="ema", content_type=XLSX_CONTENT_TYPE, **common)
	except BaseException:
		# The NRPZS spool exists before the second fetch; do not leak it if that fetch fails.
		nrpzs_file.stream.close()
		raise
	try:
		nrpzs_stats = nrpzs.ParseStats()
		truth_providers = (
			(nrpzs.natural_key(row), row) for row in nrpzs.parse_nrpzs_csv(nrpzs_file.stream, nrpzs_stats)
		)
		ema_stats = nrpzs.ParseStats()
		truth_medicines = ((ema.natural_key(row), row) for row in ema.parse_ema_xlsx(ema_file.stream, ema_stats))
		nrpzs_metrics = metrics.compute_metrics(
			source="nrpzs",
			ground_truth=truth_providers,
			stored=read_providers(conn),
			fields=NRPZS_FIELDS,
			run_at=observed_at,
			window_start=window_start,
			window_end=window_end,
		)
		ema_metrics = metrics.compute_metrics(
			source="ema",
			ground_truth=truth_medicines,
			stored=read_medicines(conn),
			fields=EMA_FIELDS,
			run_at=observed_at,
			window_start=window_start,
			window_end=window_end,
		)
	finally:
		nrpzs_file.stream.close()
		ema_file.stream.close()

	logger.info(
		"ground_truth_parsed",
		nrpzs_rows=nrpzs_stats.rows,
		nrpzs_rejected=nrpzs_stats.rejected,
		ema_rows=ema_stats.rows,
		ema_rejected=ema_stats.rejected,
	)
	# The parser counters are only complete after the generators above have been consumed. The additive field
	# makes the reduced denominator visible in the event and the README, not just in the logs.
	nrpzs_metrics = nrpzs_metrics.model_copy(update={"rejected_truth_rows": nrpzs_stats.rejected})
	ema_metrics = ema_metrics.model_copy(update={"rejected_truth_rows": ema_stats.rejected})
	files = {
		"nrpzs": ground_truth_file(nrpzs_file, "nrpzs-csv", CSV_CONTENT_TYPE),
		"ema": ground_truth_file(ema_file, "ema-xlsx", XLSX_CONTENT_TYPE),
	}
	event = build_evaluated_event(
		event_id=f"accuracy:{run_id}",
		run_id=run_id,
		run_date=observed_at.date().isoformat(),
		run_window_start=window_start,
		run_window_end=window_end,
		evaluated_at=observed_at,
		sources={"nrpzs": nrpzs_metrics, "ema": ema_metrics},
		files=files,
	)
	publish(events, event, settings.event_bus_name)
	# The local append is a convenience for the README renderer, not a publish precondition. A read-only /var/task
	# or a full disk must not fail the invocation: Lambda would retry it and emit the same deterministic id again.
	try:
		append_result(settings.result_path, event)
	except OSError as error:
		logger.warning("accuracy_result_append_failed", path=str(settings.result_path), error=str(error))
	logger.info(
		"accuracy_evaluated",
		run_id=run_id,
		nrpzs_completeness=str(nrpzs_metrics.completeness),
		ema_completeness=str(ema_metrics.completeness),
	)
	return event


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
	"""AWS Lambda entry point. Errors are logged by the runtime, never echoed to a caller."""
	settings = get_settings()
	request = EvaluationRequest.model_validate(event)
	conn: Any = None
	try:
		with tracer.start_as_current_span("evaluate accuracy"):
			conn = connect(settings.database_url)
			result = evaluate(
				settings,
				conn,
				_events_client(settings),
				run_id=request.run_id,
				run_at=request.run_at or datetime.now(UTC),
			)
		return cast("dict[str, Any]", json.loads(event_detail(result)))
	finally:
		if conn is not None:
			conn.close()
		tracer_provider.force_flush()
