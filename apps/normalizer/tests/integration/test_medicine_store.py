"""EMA medicines against a real Postgres 18: the same invariants as providers, plus the 0002 migration."""

from __future__ import annotations

import json
import threading
from typing import Any
from unittest.mock import MagicMock

import pytest

from proxyloom_contracts.acknowledgement import EmaAcknowledgement, NrpzsAcknowledgement
from proxyloom_contracts.events import MedicineUpsertedEvent, ProviderUpsertedEvent
from proxyloom_normalizer import handler, migrate
from proxyloom_normalizer.db import connect
from proxyloom_normalizer.settings import Settings

from ..support import MEDICINE_NATURAL_KEY, NATURAL_KEY, ingested_event, ingested_medicine_event, sqs_batch, sqs_message
from .conftest import query

pytestmark = pytest.mark.integration


def _events_ok() -> MagicMock:
	events = MagicMock()
	events.put_events.return_value = {"FailedEntryCount": 0}
	return events


def _run(settings: Settings, events: MagicMock, *messages: dict[str, Any]) -> dict[str, Any]:
	return handler.process_event(settings, sqs_batch(*messages), events)


def _state(db: Any) -> tuple[Any, ...]:
	return query(db, "SELECT current_version, current_content_hash, medicine_json->>'name' FROM medicines")[0]


def _versions(db: Any) -> list[tuple[Any, ...]]:
	return query(db, "SELECT version, medicine_json->>'name' FROM medicine_versions ORDER BY version")


def _entries(events: MagicMock) -> list[dict[str, Any]]:
	return [entry for call in events.put_events.call_args_list for entry in call.kwargs["Entries"]]


def test_older_event_delivered_after_a_newer_one_is_a_noop(settings: Settings, db: Any) -> None:
	events = _events_ok()
	v1 = sqs_message(ingested_medicine_event("Older name", at=1))
	v2 = sqs_message(ingested_medicine_event("Newer name", at=2))
	assert _run(settings, events, v2)["batchItemFailures"] == []
	assert _run(settings, events, v1)["batchItemFailures"] == []
	assert (_state(db)[0], _state(db)[2]) == (1, "Newer name")
	assert _versions(db) == [(1, "Newer name")]
	assert len(_entries(events)) == 1


def test_redelivery_of_the_same_event_changes_nothing(settings: Settings, db: Any) -> None:
	events = _events_ok()
	message = sqs_message(ingested_medicine_event("A", at=1, event_id="evt-same"))
	_run(settings, events, message)
	before = _state(db)
	_run(settings, events, message)
	_run(settings, events, message)
	assert _state(db) == before
	assert _versions(db) == [(1, "A")]
	assert query(db, "SELECT count(*) FROM outbox") == [(1,)]
	assert len(_entries(events)) == 1


def test_same_content_in_a_newer_event_is_a_hash_noop_that_advances_the_ordering_key(
	settings: Settings, db: Any
) -> None:
	events = _events_ok()
	_run(settings, events, sqs_message(ingested_medicine_event("A", at=1)))
	_run(settings, events, sqs_message(ingested_medicine_event("A", at=5)))
	assert _versions(db) == [(1, "A")]
	assert len(_entries(events)) == 1
	_run(settings, events, sqs_message(ingested_medicine_event("B", at=3)))
	assert _state(db)[2] == "A"


def test_each_change_writes_a_version_row_and_one_medicine_event(settings: Settings, db: Any) -> None:
	events = _events_ok()
	for at, name in ((1, "A"), (2, "B"), (3, "A")):
		_run(settings, events, sqs_message(ingested_medicine_event(name, at=at)))
	assert _versions(db) == [(1, "A"), (2, "B"), (3, "A")]
	entries = _entries(events)
	assert [entry["DetailType"] for entry in entries] == ["cz.espoem.proxyloom.medicine.upserted.v1"] * 3
	assert {entry["Source"] for entry in entries} == {"cz.espoem.proxyloom.normalizer"}
	emitted = [MedicineUpsertedEvent.model_validate_json(entry["Detail"]) for entry in entries]
	assert [(e.data.natural_key, e.data.version, e.data.medicine.name) for e in emitted] == [
		(MEDICINE_NATURAL_KEY, 1, "A"),
		(MEDICINE_NATURAL_KEY, 2, "B"),
		(MEDICINE_NATURAL_KEY, 3, "A"),
	]


def test_the_ema_notice_is_stored_with_the_row_and_every_version_and_the_event(settings: Settings, db: Any) -> None:
	events = _events_ok()
	_run(
		settings,
		events,
		sqs_message(ingested_medicine_event("A", at=1)),
		sqs_message(ingested_medicine_event("B", at=2)),
	)
	expected = EmaAcknowledgement().model_dump()
	[(current,)] = query(db, "SELECT acknowledgement FROM medicines")
	assert current == expected
	assert [row[0] for row in query(db, "SELECT acknowledgement FROM medicine_versions")] == [expected, expected]
	for entry in _entries(events):
		assert (
			MedicineUpsertedEvent.model_validate_json(entry["Detail"]).data.medicine.acknowledgement
			== EmaAcknowledgement()
		)


def test_the_database_stores_status_and_date_as_typed_columns(settings: Settings, db: Any) -> None:
	_run(settings, _events_ok(), sqs_message(ingested_medicine_event("A", at=1)))
	assert query(db, "SELECT authorisation_status::text, authorised_on::text FROM medicines") == [
		("authorised", "2018-02-08")
	]


def test_products_are_keyed_apart_and_never_collide_with_nrpzs(settings: Settings, db: Any) -> None:
	events = _events_ok()
	_run(
		settings,
		events,
		sqs_message(ingested_medicine_event("A", at=1, product_number="EMEA/H/C/004174")),
		sqs_message(ingested_medicine_event("A", at=1, product_number="EMEA/H/C/000001")),
		sqs_message(ingested_event("A", at=1)),
	)
	assert query(db, "SELECT natural_key FROM medicines ORDER BY natural_key") == [
		("ema:EMEA/H/C/000001",),
		(MEDICINE_NATURAL_KEY,),
	]
	assert query(db, "SELECT natural_key FROM providers") == [(NATURAL_KEY,)]
	assert sorted(entry["DetailType"] for entry in _entries(events)) == [
		"cz.espoem.proxyloom.medicine.upserted.v1",
		"cz.espoem.proxyloom.medicine.upserted.v1",
		"cz.espoem.proxyloom.provider.upserted.v1",
	]
	[provider_entry] = [e for e in _entries(events) if e["DetailType"] == "cz.espoem.proxyloom.provider.upserted.v1"]
	assert (
		ProviderUpsertedEvent.model_validate_json(provider_entry["Detail"]).data.acknowledgement
		== NrpzsAcknowledgement()
	)


def test_a_failed_put_events_keeps_the_medicine_event_and_redelivery_sends_it_as_a_medicine_event(
	settings: Settings, db: Any
) -> None:
	message = sqs_message(ingested_medicine_event("A", at=1), message_id="m1")
	broken = MagicMock()
	broken.put_events.side_effect = RuntimeError("EventBridge down")
	assert _run(settings, broken, message)["batchItemFailures"] == [{"itemIdentifier": "m1"}]
	assert query(db, "SELECT sent_at IS NULL FROM outbox") == [(True,)]
	working = _events_ok()
	assert _run(settings, working, message)["batchItemFailures"] == []
	assert [entry["DetailType"] for entry in _entries(working)] == ["cz.espoem.proxyloom.medicine.upserted.v1"]


_ROW_SQL = (
	"INSERT INTO medicines (natural_key, product_number, authorisation_status, current_version, "
	"current_content_hash, medicine_json, acknowledgement, source_event_time, source_event_id) "
	"VALUES (%s, %s, %s::medicine_authorisation_status, %s, %s, %s::jsonb, %s::jsonb, %s, %s)"
)


def _medicine_row(**overrides: Any) -> tuple[Any, ...]:
	row: dict[str, Any] = {
		"natural_key": MEDICINE_NATURAL_KEY,
		"product_number": "EMEA/H/C/004174",
		"authorisation_status": "authorised",
		"current_version": 1,
		"current_content_hash": "sha256:" + "a" * 64,
		"medicine_json": "{}",
		"acknowledgement": json.dumps(EmaAcknowledgement().model_dump()),
		"source_event_time": "2026-11-01T12:00:00Z",
		"source_event_id": "e",
	}
	return tuple((row | overrides).values())


def test_the_database_accepts_the_well_formed_row_the_hostile_ones_are_built_from(settings: Settings, db: Any) -> None:
	with db.cursor() as cur:
		cur.execute(_ROW_SQL, _medicine_row())
	db.commit()
	assert query(db, "SELECT count(*) FROM medicines") == [(1,)]


@pytest.mark.parametrize(
	("override", "complaint"),
	[
		({"natural_key": "ema:EMEA/H/C/004174\n"}, "violates check constraint"),
		({"natural_key": "ema:EMEA/H/C/000000", "product_number": "EMEA/H/C/000000"}, "violates check constraint"),
		({"natural_key": "nrpzs:00064165:1"}, "violates check constraint"),
		({"product_number": "EMEA/H/C/004174\n"}, "violates check constraint"),
		({"product_number": "EMEA/H/C/04174"}, "violates check constraint"),
		({"current_content_hash": "sha256:" + "A" * 64}, "violates check constraint"),
		({"current_version": 0}, "violates check constraint"),
		({"authorisation_status": "pending"}, "invalid input value for enum"),
		({"acknowledgement": '{"source": "nrpzs"}'}, "violates check constraint"),
		({"acknowledgement": '{"source": "ema", "licence": "free"}'}, "violates check constraint"),
	],
	ids=[
		"key with a trailing newline",
		"all-zero key",
		"key of the other source",
		"product number with a trailing newline",
		"product number with five digits",
		"upper-case hash digits",
		"version zero",
		"unknown status",
		"notice of the other source",
		"ema notice with another licence",
	],
)
def test_the_database_refuses_malformed_rows(
	settings: Settings, db: Any, override: dict[str, Any], complaint: str
) -> None:
	with db.cursor() as cur, pytest.raises(Exception, match=complaint):
		cur.execute(_ROW_SQL, _medicine_row(**override))
	db.rollback()


@pytest.mark.parametrize("acknowledgement", ['{"source": "nrpzs"}', '{"source": "ema"}', "{}"])
def test_the_database_pins_the_provider_acknowledgement_to_the_nrpzs_notice(
	settings: Settings, db: Any, acknowledgement: str
) -> None:
	with db.cursor() as cur, pytest.raises(Exception, match="violates check constraint"):
		cur.execute(
			"INSERT INTO providers (natural_key, ico, place_of_care_id, current_version, current_content_hash, "
			"provider_json, source_event_time, source_event_id, acknowledgement) "
			"VALUES (%s, '27082512', 'P1', 1, 'sha256:x', '{}'::jsonb, now(), 'e1', %s::jsonb)",
			(NATURAL_KEY, acknowledgement),
		)
	db.rollback()


def test_concurrent_events_for_one_product_end_in_the_newest_state(settings: Settings, db: Any) -> None:
	errors: list[BaseException] = []
	barrier = threading.Barrier(4)

	def deliver(at: int) -> None:
		try:
			barrier.wait()
			_run(settings, _events_ok(), sqs_message(ingested_medicine_event(f"name-{at}", at=at)))
		except BaseException as exc:
			errors.append(exc)

	threads = [threading.Thread(target=deliver, args=(at,)) for at in (1, 2, 3, 4)]
	for thread in threads:
		thread.start()
	for thread in threads:
		thread.join()
	assert errors == []
	assert _state(db)[2] == "name-4"
	versions = _versions(db)
	assert [number for number, _ in versions] == list(range(1, len(versions) + 1))
	assert versions[-1] == (len(versions), "name-4")


def test_migration_0002_keeps_legacy_rows_and_labels_them_nrpzs(empty_database: Settings) -> None:
	"""Apply 0001 alone, seed a provider with a sent and an unsent outbox row, then apply 0002 over them."""
	files = dict(migrate._migration_files())
	first, second = sorted(files)
	assert second.startswith("0002_")
	conn = connect(empty_database)
	try:
		with conn.cursor() as cur:
			cur.execute(files[first])
			cur.execute(
				"CREATE TABLE schema_migrations "
				"(version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
			)
			cur.execute("INSERT INTO schema_migrations (version) VALUES (%s)", (first,))
			cur.execute(
				"INSERT INTO providers (natural_key, ico, place_of_care_id, current_version, current_content_hash, "
				"provider_json, source_event_time, source_event_id) "
				"VALUES (%s, '27082512', 'P1', 1, 'sha256:x', '{}'::jsonb, now(), 'e1')",
				(NATURAL_KEY,),
			)
			cur.execute(
				"INSERT INTO provider_versions (natural_key, version, content_hash, provider_json, source_event_time, "
				"source_event_id) VALUES (%s, 1, 'sha256:x', '{}'::jsonb, now(), 'e1')",
				(NATURAL_KEY,),
			)
			cur.execute(
				"INSERT INTO outbox (natural_key, version, event_id, event_json, sent_at) "
				"VALUES (%s, 1, 'k:1', '{}'::jsonb, now())",
				(NATURAL_KEY,),
			)
			cur.execute(
				"INSERT INTO outbox (natural_key, version, event_id, event_json) "
				"VALUES (%s, 2, 'k:2', '{\"type\": \"cz.espoem.proxyloom.provider.upserted.v1\"}'::jsonb)",
				(NATURAL_KEY,),
			)
		conn.commit()
		assert migrate.apply_migrations(conn) == [second]
		expected = NrpzsAcknowledgement().model_dump()
		assert query(conn, "SELECT acknowledgement FROM providers") == [(expected,)]
		assert query(conn, "SELECT acknowledgement FROM provider_versions") == [(expected,)]
		assert query(conn, "SELECT version FROM outbox ORDER BY version") == [(1,), (2,)]
		# The unsent legacy row still goes out as a provider event.
		from proxyloom_normalizer.outbox import drain_outbox

		events = _events_ok()
		assert drain_outbox(conn, NATURAL_KEY, events, "default") == 1
		assert [entry["DetailType"] for entry in _entries(events)] == ["cz.espoem.proxyloom.provider.upserted.v1"]
		# Applying again changes nothing.
		assert migrate.apply_migrations(conn) == []
	finally:
		conn.close()
