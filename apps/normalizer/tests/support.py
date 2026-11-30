"""Builders shared by the normalizer unit and integration tests."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.medicine import MedicineRecord
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer.handler import INGESTED_EVENT_TYPE, MEDICINE_INGESTED_EVENT_TYPE

T0 = datetime(2026, 11, 1, 12, 0, tzinfo=UTC)
TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
NATURAL_KEY = "nrpzs:27082512:P1"
MEDICINE_NATURAL_KEY = "ema:EMEA/H/C/004174"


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


def medicine_dict(name: str = "Ozempic", product_number: str = "EMEA/H/C/004174") -> dict[str, Any]:
	return {
		"product_number": product_number,
		"name": name,
		"active_substance": "semaglutide",
		"therapeutic_areas": ["Diabetes Mellitus, Type 2"],
		"atc_code": "A10BJ06",
		"authorisation_status": "authorised",
		"authorised_on": "2018-02-08",
		"marketing_authorisation_holder": "Novo Nordisk A/S",
		"epar_url": "https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic",
		"acknowledgement": {
			"source": "ema",
			"licence": "EMA legal notice",
			"notice_url": "https://www.ema.europa.eu/en/about-us/legal-notice",
			"credited_to": "European Medicines Agency",
		},
	}


def ingested_medicine_event(
	name: str = "Ozempic",
	*,
	at: int = 0,
	event_id: str | None = None,
	traceparent: str | None = None,
	product_number: str = "EMEA/H/C/004174",
) -> dict[str, Any]:
	"""The ingested EMA CloudEvent as a dict; `at` is seconds after T0."""
	event = CloudEvent[MedicineRecord](
		id=event_id or f"evt-{uuid.uuid4()}",
		source="https://proxyloom/ingest",
		type=MEDICINE_INGESTED_EVENT_TYPE,
		time=T0 + timedelta(seconds=at),
		dataschema="https://raw.githubusercontent.com/espoem/proxyloom/main/packages/contracts/schema/medicine.record.v1.json",
		traceparent=traceparent,
		data=MedicineRecord.model_validate(medicine_dict(name, product_number)),
	)
	return event.model_dump(mode="json", exclude_none=True)


def sqs_message(event: dict[str, Any], message_id: str | None = None) -> dict[str, Any]:
	"""An SQS record carrying the EventBridge envelope around the CloudEvent."""
	detail_type = (
		"medicine.record.ingested" if event["type"] == MEDICINE_INGESTED_EVENT_TYPE else "provider.record.ingested"
	)
	envelope = {"detail-type": detail_type, "source": "cz.espoem.proxyloom.ingest", "detail": event}
	return {"messageId": message_id or f"msg-{uuid.uuid4()}", "body": json.dumps(envelope)}


def sqs_batch(*messages: dict[str, Any]) -> dict[str, Any]:
	return {"Records": list(messages)}
