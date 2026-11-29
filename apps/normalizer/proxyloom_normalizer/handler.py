"""AWS Lambda handler for the SQS-triggered normalizer."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from typing import Any

import boto3  # type: ignore[import-untyped]
import structlog

from proxyloom_contracts.events import (
	PROVIDER_UPSERTED_V1_TYPE,
	ProviderUpsertedData,
	ProviderUpsertedEvent,
	provider_upserted_dataschema,
)
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_contracts.types import SourceAttribution
from proxyloom_normalizer.settings import get_settings
from proxyloom_normalizer.upsert import upsert_provider

logger = structlog.get_logger("proxyloom.normalizer")

_CONTRACTS_VERSION = "0.0.0"


def _events_client() -> Any:
	settings = get_settings()
	kwargs: dict[str, Any] = {"region_name": settings.aws_region}
	if settings.aws_endpoint_url:
		kwargs["endpoint_url"] = settings.aws_endpoint_url
	return boto3.client("events", **kwargs)


def _extract_detail(record: dict[str, Any]) -> dict[str, Any]:
	body = json.loads(record["body"])
	if isinstance(body, dict) and isinstance(body.get("detail"), dict):
		detail = body["detail"]
		if isinstance(detail, dict):
			return {str(k): v for k, v in detail.items()}
		raise ValueError("unexpected message body")
	if isinstance(body, dict):
		return {str(k): v for k, v in body.items()}
	raise ValueError("unexpected message body")


def _emit_upserted(result: Any, record: ProviderRecord) -> None:
	settings = get_settings()
	attribution = SourceAttribution(
		source_name="NRPZS (ÚZIS ČR)",
		source_url=None,
		licence="CC BY 4.0",
		retrieved_at=datetime.now(UTC),
	)
	data = ProviderUpsertedData(
		natural_key=result.natural_key,
		version=result.version,
		content_hash=result.content_hash,
		provider=record,
		attribution=attribution,
	)
	event = ProviderUpsertedEvent(
		id=str(uuid.uuid4()),
		source="https://proxyloom/normalizer",
		type=PROVIDER_UPSERTED_V1_TYPE,
		time=datetime.now(UTC),
		dataschema=provider_upserted_dataschema(_CONTRACTS_VERSION),
		data=data,
	)
	entry: dict[str, Any] = {
		"Source": "cz.espoem.proxyloom.normalizer",
		"DetailType": "provider.upserted",
		"Detail": json.dumps(event.model_dump(mode="json")),
		"EventBusName": settings.event_bus_name,
	}
	_events_client().put_events(Entries=[entry])


def handler(event: dict[str, Any], context: Any = None) -> dict[str, Any]:
	batch_item_failures: list[dict[str, str]] = []
	for sqs_record in event.get("Records", []):
		message_id = sqs_record.get("messageId", "")
		try:
			detail = _extract_detail(sqs_record)
			record = ProviderRecord.model_validate(detail.get("data", detail))
			result = upsert_provider(get_settings(), record)
			if result.changed:
				_emit_upserted(result, record)
				logger.info(
					"provider_upserted",
					natural_key=result.natural_key,
					version=result.version,
				)
			else:
				logger.info("provider_unchanged", natural_key=result.natural_key)
		except Exception as exc:
			logger.exception("normalizer_record_failed", error_type=type(exc).__name__)
			if message_id:
				batch_item_failures.append({"itemIdentifier": message_id})
	return {"batchItemFailures": batch_item_failures}
