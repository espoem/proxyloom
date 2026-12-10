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
	store_not_evaluable,
	store_result,
)
from proxyloom_accuracy_eval.fields import EMA_FIELDS, NRPZS_FIELDS
from proxyloom_accuracy_eval.ground_truth import (
	CSV_CONTENT_TYPE,
	XLSX_CONTENT_TYPE,
	DownloadedFile,
	download,
)
from proxyloom_accuracy_eval.settings import Settings, get_settings
from proxyloom_accuracy_eval.staging import StagedFile, stage_ground_truth, staged_fetch
from proxyloom_accuracy_eval.store import read_medicines, read_providers
from proxyloom_contracts.accuracy import AccuracyEvaluatedEvent, Rfc3339DateTime
from proxyloom_contracts.crawl import CrawlFinishedEvent
from proxyloom_runtime.db import connect_with_ssm_password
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
	window_start: Rfc3339DateTime | None = Field(
		default=None,
		description="Start of the crawl window: the crawl's `crawled_at`. With `window_end`, replaces the default.",
	)
	window_end: Rfc3339DateTime | None = Field(
		default=None, description="End of the crawl window: the crawl's `finished_at`."
	)
	staged: dict[str, StagedFile] | None = Field(
		default=None, description="Ground-truth files already in S3 (the two-function deployment); unset: download."
	)


def _client(service: str, settings: Settings) -> Any:
	kwargs: dict[str, Any] = {"region_name": settings.aws_region}
	if settings.aws_endpoint_url:
		kwargs["endpoint_url"] = settings.aws_endpoint_url
	return boto3.client(service, **kwargs)


def evaluate(
	settings: Settings,
	conn: Any,
	events: Any,
	*,
	run_id: str,
	run_at: datetime,
	fetch: Fetch = download,
	s3: Any = None,
	window: tuple[datetime, datetime] | None = None,
) -> AccuracyEvaluatedEvent:
	"""Fetch both ground-truth files, compute all metrics, publish the event and record it locally.

	`window` is the crawl's own `[crawled_at, finished_at]` (every record carries `crawled_at`). Without it, the window
	is the minutes before `run_at`, which only fits a run evaluated right after it ended (a by-hand run).
	"""
	EvaluationRequest(run_id=run_id, run_at=run_at)
	observed_at = run_at.astimezone(UTC)
	if window is None:
		window = (observed_at - timedelta(minutes=settings.run_window_minutes), observed_at)
	window_start, window_end = window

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
	if s3 is not None and settings.result_bucket is not None:
		# The durable result goes first: if it fails nothing is published and the retry starts over.
		key = store_result(s3, settings.result_bucket, event)
		logger.info("accuracy_result_stored", bucket=settings.result_bucket, key=key)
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


def _events_client(settings: Settings) -> Any:
	return _client("events", settings)


def _connect(settings: Settings) -> Any:
	return connect_with_ssm_password(
		settings.database_url,
		parameter=settings.database_password_parameter,
		region=settings.aws_region,
		endpoint_url=settings.aws_endpoint_url,
	)


def _run(settings: Settings, request: EvaluationRequest, *, fetch: Fetch, s3: Any = None) -> dict[str, Any]:
	conn: Any = None
	try:
		with tracer.start_as_current_span("evaluate accuracy"):
			conn = _connect(settings)
			result = evaluate(
				settings,
				conn,
				_events_client(settings),
				run_id=request.run_id,
				run_at=request.run_at or datetime.now(UTC),
				fetch=fetch,
				s3=s3,
				window=None
				if request.window_start is None or request.window_end is None
				else (request.window_start, request.window_end),
			)
		return cast("dict[str, Any]", json.loads(event_detail(result)))
	finally:
		if conn is not None:
			conn.close()
		tracer_provider.force_flush()


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
	"""Evaluate in one process: download both files, compare, publish. A local run, not the deployed path."""
	settings = get_settings()
	return _run(settings, EvaluationRequest.model_validate(event), fetch=download)


def evaluate_handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
	"""The deployed evaluator, inside the VPC: compare against the staged files, store the result, publish.

	Errors are logged by the runtime, never echoed to a caller.
	"""
	settings = get_settings()
	request = EvaluationRequest.model_validate(event)
	if request.staged is None or settings.result_bucket is None:
		raise ValueError("the evaluating function needs staged ground-truth files and RESULT_BUCKET")
	s3 = _client("s3", settings)
	return _run(settings, request, fetch=staged_fetch(s3, settings.result_bucket, request.staged), s3=s3)


def stage_handler(event: dict[str, Any], context: Any = None) -> dict[str, int]:
	"""The staging function, outside the VPC: one `crawl.finished.v1` per SQS message (batch size 1).

	It downloads both official files into the raw bucket and starts the evaluating function asynchronously. A failure
	raises, so the queue redelivers the message and parks it in its dead-letter queue after three receives.
	"""
	settings = get_settings()
	if settings.result_bucket is None or settings.evaluator_function_name is None:
		raise ValueError("the staging function needs RESULT_BUCKET and EVALUATOR_FUNCTION_NAME")
	s3 = _client("s3", settings)
	started = 0
	for sqs_record in event.get("Records", []):
		finished = CrawlFinishedEvent.model_validate_json(sqs_record["body"])
		run_id = finished.data.crawl_id
		if finished.data.providers_sent + finished.data.medicines_sent == 0:
			# A crawl that delivered nothing (a refused Source, an empty list) has nothing to compare: say so, and do
			# not score the database as it stood before the crawl.
			store_not_evaluable(
				s3, settings.result_bucket, run_id, "the crawl delivered no records", finished.data.finished_at
			)
			logger.info("accuracy_evaluation_skipped", run_id=run_id)
			continue
		with tracer.start_as_current_span("stage ground truth"):
			staged = stage_ground_truth(settings, s3, settings.result_bucket, run_id)
		# The window is the crawl's own, so a delayed or retried message scores the same records the same way.
		request = EvaluationRequest(
			run_id=run_id,
			staged=staged,
			window_start=finished.data.crawled_at,
			window_end=finished.data.finished_at,
		)
		_client("lambda", settings).invoke(
			FunctionName=settings.evaluator_function_name,
			InvocationType="Event",
			Payload=request.model_dump_json(exclude_none=True).encode("utf-8"),
		)
		logger.info("accuracy_evaluation_started", run_id=run_id)
		started += 1
	tracer_provider.force_flush()
	return {"started": started}
