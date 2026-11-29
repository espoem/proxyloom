"""AWS Lambda handler for the SQS-triggered normalizer."""

from __future__ import annotations

import json
from functools import cache
from typing import Any

import boto3  # type: ignore[import-untyped]
import structlog
from opentelemetry.trace import SpanKind

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer.db import connect
from proxyloom_normalizer.outbox import drain_outbox
from proxyloom_normalizer.settings import Settings, get_settings
from proxyloom_normalizer.upsert import IngestedRecord, Outcome, upsert_provider
from proxyloom_runtime.telemetry import build_tracer_provider, context_from_traceparent, current_traceparent

logger = structlog.get_logger("proxyloom.normalizer")

INGESTED_EVENT_TYPE = "cz.espoem.proxyloom.provider.record.ingested.v1"

tracer_provider = build_tracer_provider("proxyloom-normalizer")
tracer = tracer_provider.get_tracer("proxyloom.normalizer")


@cache
def _events_client_for(region: str, endpoint_url: str | None) -> Any:
	"""One EventBridge client per target for the life of the Lambda execution environment."""
	kwargs: dict[str, Any] = {"region_name": region}
	if endpoint_url:
		kwargs["endpoint_url"] = endpoint_url
	return boto3.client("events", **kwargs)


def _events_client(settings: Settings) -> Any:
	return _events_client_for(settings.aws_region, settings.aws_endpoint_url)


def parse_message(body: str) -> IngestedRecord:
	"""Read the ingested CloudEvent from an SQS body (the EventBridge envelope or the bare CloudEvent)."""
	payload = json.loads(body)
	if not isinstance(payload, dict):
		raise ValueError("unexpected message body")
	detail = payload.get("detail", payload)
	event = CloudEvent[ProviderRecord].model_validate(detail)
	if event.type != INGESTED_EVENT_TYPE:
		raise ValueError("unexpected event type")
	return IngestedRecord(record=event.data, event_id=event.id, event_time=event.time, traceparent=event.traceparent)


def process_event(settings: Settings, event: dict[str, Any], events: Any) -> dict[str, Any]:
	"""Handle an SQS batch and report the messages to retry (partial batch response)."""
	failures: list[dict[str, str]] = []
	conn: Any = None
	try:
		for sqs_record in event.get("Records", []):
			message_id = sqs_record.get("messageId", "")
			try:
				ingested = parse_message(sqs_record["body"])
				with tracer.start_as_current_span(
					"normalize provider",
					context=context_from_traceparent(ingested.traceparent),
					kind=SpanKind.CONSUMER,
				):
					if conn is None:
						conn = connect(settings)
					result = upsert_provider(conn, ingested, current_traceparent())
					# Also re-sends an event left unsent by an earlier failed attempt for this key.
					sent = drain_outbox(conn, result.natural_key, events, settings.event_bus_name)
				logger.info(
					"provider_processed",
					natural_key=result.natural_key,
					version=result.version,
					outcome=result.outcome,
					events_sent=sent,
				)
				if result.outcome is Outcome.STALE:
					logger.info("provider_event_not_newer", natural_key=result.natural_key)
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
