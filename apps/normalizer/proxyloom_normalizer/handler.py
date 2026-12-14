"""AWS Lambda handler for the SQS-triggered normalizer."""

from __future__ import annotations

import json
from collections.abc import Callable
from functools import cache
from typing import Any

import boto3  # type: ignore[import-untyped]
import structlog
from botocore.config import Config  # type: ignore[import-untyped]
from opentelemetry.trace import SpanKind

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.medicine import MedicineRecord
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer.db import connect
from proxyloom_normalizer.medicines import IngestedMedicine, upsert_medicine
from proxyloom_normalizer.outbox import drain_outbox
from proxyloom_normalizer.settings import Settings, get_settings
from proxyloom_normalizer.upsert import IngestedRecord, Outcome, upsert_provider
from proxyloom_runtime.telemetry import build_tracer_provider, context_from_traceparent, current_traceparent

logger = structlog.get_logger("proxyloom.normalizer")

INGESTED_EVENT_TYPE = "cz.espoem.proxyloom.provider.record.ingested.v1"
MEDICINE_INGESTED_EVENT_TYPE = "cz.espoem.proxyloom.medicine.record.ingested.v1"

tracer_provider = build_tracer_provider("proxyloom-normalizer")
tracer = tracer_provider.get_tracer("proxyloom.normalizer")


EVENTS_READ_TIMEOUT_SECONDS = 5


def bounded_config(read_timeout_seconds: float) -> Config:
	"""A client that gives control back in a bounded time, so SIGTERM is honoured within the grace period.

	`total_max_attempts: 1` is one call and no retry: a message that fails is redelivered by the queue, not retried
	inside a stalled connection.
	"""
	return Config(connect_timeout=2, read_timeout=read_timeout_seconds, retries={"total_max_attempts": 1})


@cache
def _events_client_for(region: str, endpoint_url: str | None) -> Any:
	"""One EventBridge client per target for the life of the Lambda execution environment."""
	kwargs: dict[str, Any] = {"region_name": region, "config": bounded_config(EVENTS_READ_TIMEOUT_SECONDS)}
	if endpoint_url:
		kwargs["endpoint_url"] = endpoint_url
	return boto3.client("events", **kwargs)


def _events_client(settings: Settings) -> Any:
	return _events_client_for(settings.aws_region, settings.aws_endpoint_url)


def parse_message(body: str) -> IngestedRecord | IngestedMedicine:
	"""Read the ingested CloudEvent from an SQS body (the EventBridge envelope or the bare CloudEvent).

	The event type picks the record model, so an NRPZS record never validates as an EMA one or the other way round.
	"""
	payload = json.loads(body)
	if not isinstance(payload, dict):
		raise ValueError("unexpected message body")
	detail = payload.get("detail", payload)
	if not isinstance(detail, dict):
		raise ValueError("unexpected event detail")
	if detail.get("type") == MEDICINE_INGESTED_EVENT_TYPE:
		medicine = CloudEvent[MedicineRecord].model_validate(detail)
		return IngestedMedicine(
			record=medicine.data, event_id=medicine.id, event_time=medicine.time, traceparent=medicine.traceparent
		)
	if detail.get("type") != INGESTED_EVENT_TYPE:
		raise ValueError("unexpected event type")
	event = CloudEvent[ProviderRecord].model_validate(detail)
	return IngestedRecord(record=event.data, event_id=event.id, event_time=event.time, traceparent=event.traceparent)


def process_event(
	settings: Settings, event: dict[str, Any], events: Any, should_stop: Callable[[], bool] | None = None
) -> dict[str, Any]:
	"""Handle an SQS batch and report the messages to retry (partial batch response).

	Once `should_stop` is true the records not yet started are reported as failures, so the queue redelivers them and
	the worker can exit within the grace period instead of finishing a long batch.
	"""
	failures: list[dict[str, str]] = []
	conn: Any = None
	try:
		for sqs_record in event.get("Records", []):
			message_id = sqs_record.get("messageId", "")
			if should_stop is not None and should_stop():
				if message_id:
					failures.append({"itemIdentifier": message_id})
				continue
			try:
				ingested = parse_message(sqs_record["body"])
				with tracer.start_as_current_span(
					"normalize record",
					context=context_from_traceparent(ingested.traceparent),
					kind=SpanKind.CONSUMER,
				):
					if conn is None:
						conn = connect(settings)
					if isinstance(ingested, IngestedMedicine):
						result = upsert_medicine(conn, ingested, current_traceparent())
					else:
						result = upsert_provider(conn, ingested, current_traceparent())
					# Also re-sends an event left unsent by an earlier failed attempt for this key.
					sent = drain_outbox(conn, result.natural_key, events, settings.event_bus_name)
				logger.info(
					"record_processed",
					natural_key=result.natural_key,
					version=result.version,
					outcome=result.outcome,
					events_sent=sent,
				)
				if result.outcome is Outcome.STALE:
					logger.info("record_event_not_newer", natural_key=result.natural_key)
			except Exception as exc:
				logger.exception("normalizer_record_failed", error_type=type(exc).__name__)
				if message_id:
					failures.append({"itemIdentifier": message_id})
	finally:
		if conn is not None:
			conn.close()
		tracer_provider.force_flush()
	return {"batchItemFailures": failures}


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
	settings = get_settings()
	return process_event(settings, event, _events_client(settings))
