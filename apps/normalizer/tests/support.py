"""Builders shared by the normalizer unit and integration tests."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer.handler import INGESTED_EVENT_TYPE

T0 = datetime(2026, 11, 1, 12, 0, tzinfo=UTC)
TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
NATURAL_KEY = "nrpzs:27082512:P1"


def record_dict(name: str = "Nemocnice", place: str = "P1") -> dict[str, Any]:
	return {
		"ico": "27082512",
		"place_of_care_id": place,
		"name": name,
		"provider_type": "nemocnice",
		"specialties": ["interní"],
		"address": {
			"region": "Hlavní město Praha",
			"district": "Praha",
			"municipality": "Praha",
			"postal_code": "15000",
		},
	}


def ingested_event(
	name: str = "Nemocnice",
	*,
	at: int = 0,
	event_id: str | None = None,
	traceparent: str | None = None,
	place: str = "P1",
) -> dict[str, Any]:
	"""The ingested CloudEvent as a dict; `at` is seconds after T0."""
	event = CloudEvent[ProviderRecord](
		id=event_id or f"evt-{uuid.uuid4()}",
		source="https://proxyloom/ingest",
		type=INGESTED_EVENT_TYPE,
		time=T0 + timedelta(seconds=at),
		dataschema="https://raw.githubusercontent.com/espoem/proxyloom/main/packages/contracts/schema/provider.record.v1.json",
		traceparent=traceparent,
		data=ProviderRecord.model_validate(record_dict(name, place)),
	)
	return event.model_dump(mode="json", exclude_none=True)


def sqs_message(event: dict[str, Any], message_id: str | None = None) -> dict[str, Any]:
	"""An SQS record carrying the EventBridge envelope around the CloudEvent."""
	envelope = {"detail-type": "provider.record.ingested", "source": "cz.espoem.proxyloom.ingest", "detail": event}
	return {"messageId": message_id or f"msg-{uuid.uuid4()}", "body": json.dumps(envelope)}


def sqs_batch(*messages: dict[str, Any]) -> dict[str, Any]:
	return {"Records": list(messages)}
