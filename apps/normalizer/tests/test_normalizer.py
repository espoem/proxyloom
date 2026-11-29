"""Unit tests for the normalizer parts that need no database."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any
from unittest.mock import MagicMock

import pytest

from proxyloom_contracts.events import ProviderUpsertedEvent
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_normalizer import events, handler, telemetry, upsert
from proxyloom_normalizer.settings import Settings

from .support import NATURAL_KEY, TRACE_ID, ingested_event, record_dict, sqs_batch, sqs_message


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
	assert parsed.event_id == "evt-1"
	assert parsed.record.place_of_care_id == "P1"
	assert parsed.traceparent == f"00-{TRACE_ID}-b7ad6b7169203331-01"


def test_parse_message_accepts_a_bare_cloudevent_body() -> None:
	assert handler.parse_message(json.dumps(ingested_event())).record.ico == "27082512"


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


def test_dataschema_pins_the_installed_contracts_version() -> None:
	from importlib.metadata import version

	assert f"contracts-v{version('proxyloom-contracts')}/" in str(_upserted(None).dataschema)
	assert events.contracts_version() == version("proxyloom-contracts")


def test_upserted_event_omits_an_absent_traceparent() -> None:
	assert "traceparent" not in json.loads(_upserted(None).model_dump_json(exclude_none=True))


def test_current_traceparent_continues_the_incoming_trace() -> None:
	incoming = f"00-{TRACE_ID}-b7ad6b7169203331-01"
	ctx = telemetry.context_from_traceparent(incoming)
	with handler.tracer.start_as_current_span("t", context=ctx):
		emitted = telemetry.current_traceparent()
	assert emitted is not None
	assert emitted.split("-")[1] == TRACE_ID
	assert emitted != incoming
