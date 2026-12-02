"""Unit tests for the normalizer parts that need no database."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any
from unittest.mock import MagicMock

import pytest

from proxyloom_contracts.events import MedicineUpsertedEvent, ProviderUpsertedEvent
from proxyloom_contracts.medicine import MedicineRecord
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer import events, handler, upsert
from proxyloom_normalizer.medicines import IngestedMedicine
from proxyloom_normalizer.settings import Settings
from proxyloom_runtime.telemetry import context_from_traceparent, current_traceparent

from .support import (
	MEDICINE_NATURAL_KEY,
	NATURAL_KEY,
	TRACE_ID,
	ingested_event,
	ingested_medicine_event,
	medicine_dict,
	record_dict,
	sqs_batch,
	sqs_message,
)


def test_content_hash_stable() -> None:
	record = ProviderRecord.model_validate(record_dict())
	assert upsert.compute_content_hash(record) == upsert.compute_content_hash(record)
	assert upsert.compute_content_hash(record).startswith("sha256:")


def test_content_hash_changes_with_content() -> None:
	r1 = ProviderRecord.model_validate(record_dict())
	r2 = ProviderRecord.model_validate(record_dict("Jiné"))
	assert upsert.compute_content_hash(r1) != upsert.compute_content_hash(r2)


def test_parse_message_reads_the_cloudevent_from_the_eventbridge_envelope() -> None:
	event = ingested_event(event_id="evt-1", traceparent=f"00-{TRACE_ID}-b7ad6b7169203331-01")
	parsed = handler.parse_message(sqs_message(event)["body"])
	assert isinstance(parsed, upsert.IngestedRecord)
	assert parsed.event_id == "evt-1"
	assert parsed.record.place_of_care_id == "P1"
	assert parsed.traceparent == f"00-{TRACE_ID}-b7ad6b7169203331-01"


def test_parse_message_accepts_a_bare_cloudevent_body() -> None:
	parsed = handler.parse_message(json.dumps(ingested_event()))
	assert isinstance(parsed, upsert.IngestedRecord)
	assert parsed.record.ico == "27082512"


def _wrong_type() -> dict[str, Any]:
	return {**ingested_event(), "type": "cz.espoem.proxyloom.provider.upserted.v1"}


def _bad_ico() -> dict[str, Any]:
	event = ingested_event()
	event["data"]["ico"] = "00000000"
	return event


def _naive_time() -> dict[str, Any]:
	return {**ingested_event(), "time": "2026-11-01T12:00:00"}


BAD_BODIES: list[tuple[str, str]] = [
	("not json", "{not json"),
	("json array", "[]"),
	("json null", "null"),
	("empty object", "{}"),
	("detail is a string", json.dumps({"detail": "x"})),
	("wrong event type", json.dumps({"detail": _wrong_type()})),
	("invalid record", json.dumps({"detail": _bad_ico()})),
	("naive timestamp", json.dumps({"detail": _naive_time()})),
	("missing data", json.dumps({"detail": {k: v for k, v in ingested_event().items() if k != "data"}})),
]


@pytest.mark.parametrize(("label", "body"), BAD_BODIES, ids=[label for label, _ in BAD_BODIES])
def test_parse_message_rejects_hostile_bodies(label: str, body: str) -> None:
	with pytest.raises(ValueError, match=r"."):
		handler.parse_message(body)


def test_handler_reports_only_the_unparseable_message_without_touching_the_database() -> None:
	bad = {"messageId": "m2", "body": "{not json"}
	unreachable = Settings(database_url="postgresql://u:p@127.0.0.1:1/none")
	result = handler.process_event(unreachable, sqs_batch(bad), MagicMock())
	assert result == {"batchItemFailures": [{"itemIdentifier": "m2"}]}


def _upserted(traceparent: str | None) -> ProviderUpsertedEvent:
	return events.build_upserted_event(
		event_id="k:1",
		natural_key=NATURAL_KEY,
		version=1,
		content_hash="sha256:" + "0" * 64,
		record=ProviderRecord.model_validate(record_dict()),
		observed_at=datetime(2026, 11, 1, tzinfo=UTC),
		traceparent=traceparent,
	)


def test_dataschema_follows_the_installed_contracts_version() -> None:
	"""The URL names the tag `contracts-v<installed version>`; it resolves once the release PR has tagged it."""
	from importlib.metadata import version

	installed = version("proxyloom-contracts")
	assert str(_upserted(None).dataschema) == (
		f"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{installed}/"
		"packages/contracts/schema/provider.upserted.v1.json"
	)
	assert events.contracts_version() == installed


def test_content_hash_binds_the_record_even_if_the_callers_input_is_mutated_later() -> None:
	data = record_dict()
	record = ProviderRecord.model_validate(data)
	before = upsert.compute_content_hash(record)
	data["specialties"].append("chirurgie")
	data["address"]["municipality"] = "Brno"
	assert upsert.compute_content_hash(record) == before
	with pytest.raises(AttributeError):
		record.specialties.append("x")  # type: ignore[attr-defined]


def test_upserted_event_omits_an_absent_traceparent() -> None:
	assert "traceparent" not in json.loads(_upserted(None).model_dump_json(exclude_none=True))


def test_current_traceparent_continues_the_incoming_trace() -> None:
	incoming = f"00-{TRACE_ID}-b7ad6b7169203331-01"
	ctx = context_from_traceparent(incoming)
	with handler.tracer.start_as_current_span("t", context=ctx):
		emitted = current_traceparent()
	assert emitted is not None
	assert emitted.split("-")[1] == TRACE_ID
	assert emitted != incoming


def test_parse_message_reads_an_ema_event_into_a_medicine() -> None:
	event = ingested_medicine_event(event_id="evt-m1", traceparent=f"00-{TRACE_ID}-b7ad6b7169203331-01")
	parsed = handler.parse_message(sqs_message(event)["body"])
	assert isinstance(parsed, IngestedMedicine)
	assert parsed.record.product_number == "EMEA/H/C/004174"
	assert (parsed.event_id, parsed.traceparent) == ("evt-m1", f"00-{TRACE_ID}-b7ad6b7169203331-01")


def test_parse_message_does_not_mix_up_the_two_sources() -> None:
	"""An event is read with the model of its own type: NRPZS data under an EMA type is rejected, and the reverse."""
	as_ema = {**ingested_event(), "type": handler.MEDICINE_INGESTED_EVENT_TYPE}
	as_nrpzs = {**ingested_medicine_event(), "type": handler.INGESTED_EVENT_TYPE}
	for event in (as_ema, as_nrpzs):
		with pytest.raises(ValueError, match=r"."):
			handler.parse_message(json.dumps({"detail": event}))


def _bad_product_number() -> dict[str, Any]:
	event = ingested_medicine_event()
	event["data"]["product_number"] = "EMEA/H/C/004174\n"
	return event


def _all_zero_product_number() -> dict[str, Any]:
	event = ingested_medicine_event()
	event["data"]["product_number"] = "EMEA/H/C/000000"
	return event


def _missing_acknowledgement() -> dict[str, Any]:
	event = ingested_medicine_event()
	del event["data"]["acknowledgement"]
	return event


@pytest.mark.parametrize(
	"event",
	[_bad_product_number(), _all_zero_product_number(), _missing_acknowledgement()],
	ids=["trailing newline", "all-zero id", "no acknowledgement"],
)
def test_parse_message_rejects_hostile_ema_records(event: dict[str, Any]) -> None:
	with pytest.raises(ValueError, match=r"."):
		handler.parse_message(json.dumps({"detail": event}))


def test_medicine_content_hash_follows_the_content() -> None:
	one = MedicineRecord.model_validate(medicine_dict())
	assert upsert.compute_content_hash(one) == upsert.compute_content_hash(
		MedicineRecord.model_validate(medicine_dict())
	)
	assert upsert.compute_content_hash(one) != upsert.compute_content_hash(
		MedicineRecord.model_validate(medicine_dict("Wegovy"))
	)


def test_the_medicine_event_carries_the_ema_acknowledgement_and_a_medicine_dataschema() -> None:
	event = events.build_medicine_upserted_event(
		event_id="k:1",
		natural_key=MEDICINE_NATURAL_KEY,
		version=1,
		content_hash="sha256:" + "0" * 64,
		record=MedicineRecord.model_validate(medicine_dict()),
		observed_at=datetime(2026, 11, 1, tzinfo=UTC),
		traceparent=None,
	)
	assert isinstance(event, MedicineUpsertedEvent)
	assert event.data.medicine.acknowledgement.credited_to == "European Medicines Agency"
	assert str(event.dataschema).endswith("/packages/contracts/schema/medicine.upserted.v1.json")
	assert "traceparent" not in json.loads(event.model_dump_json(exclude_none=True))


def test_the_provider_event_carries_the_nrpzs_acknowledgement() -> None:
	event = _upserted(None)
	assert event.data.acknowledgement is not None
	assert (event.data.acknowledgement.licence, event.data.acknowledgement.credited_to) == ("CC BY 4.0", "ÚZIS ČR")


@pytest.mark.parametrize(
	"event_type",
	["cz.espoem.proxyloom.provider.upserted.v1", "cz.espoem.proxyloom.medicine.upserted.v1"],
)
def test_the_outbox_sends_the_cloudevent_type_as_the_eventbridge_detail_type(event_type: str) -> None:
	from proxyloom_normalizer.outbox import drain_outbox

	event = {"id": "k:1", "type": event_type, "data": {}}
	conn = MagicMock()
	conn.cursor.return_value.__enter__.return_value.fetchall.return_value = [(1, event)]
	bus = MagicMock()
	bus.put_events.return_value = {"FailedEntryCount": 0}
	assert drain_outbox(conn, "k", bus, "default") == 1
	[entry] = bus.put_events.call_args.kwargs["Entries"]
	assert entry["DetailType"] == event_type
	assert json.loads(entry["Detail"]) == event


def test_a_skipped_medicine_write_without_an_existing_row_is_an_error_not_a_crash_on_none() -> None:
	from proxyloom_normalizer.medicines import upsert_medicine

	parsed = handler.parse_message(sqs_message(ingested_medicine_event())["body"])
	assert isinstance(parsed, IngestedMedicine)
	conn = MagicMock()
	# No previous row and an upsert that wrote nothing: impossible in the database, so the code says so.
	conn.cursor.return_value.__enter__.return_value.fetchone.return_value = None
	with pytest.raises(RuntimeError, match="no existing row"):
		upsert_medicine(conn, parsed, None)
	conn.rollback.assert_called_once()
