"""Normalizer invariants against a real Postgres 18: ordering, hash no-op, history, outbox, migrations."""

from __future__ import annotations

import threading
from typing import Any
from unittest.mock import MagicMock

import pytest

from proxyloom_contracts.events import ProviderUpsertedEvent
from proxyloom_normalizer import handler, migrate
from proxyloom_normalizer.db import connect
from proxyloom_normalizer.settings import Settings

from ..support import NATURAL_KEY, ingested_event, sqs_batch, sqs_message
from .conftest import query

pytestmark = pytest.mark.integration


def _events_ok() -> MagicMock:
	events = MagicMock()
	events.put_events.return_value = {"FailedEntryCount": 0}
	return events


def _run(settings: Settings, events: MagicMock, *messages: dict[str, Any]) -> dict[str, Any]:
	return handler.process_event(settings, sqs_batch(*messages), events)


def _state(db: Any) -> tuple[Any, ...]:
	return query(db, "SELECT current_version, current_content_hash, provider_json->>'name' FROM providers")[0]


def _versions(db: Any) -> list[tuple[Any, ...]]:
	return query(db, "SELECT version, provider_json->>'name' FROM provider_versions ORDER BY version")


def _sent_names(events: MagicMock) -> list[str]:
	import json

	return [
		json.loads(entry["Detail"])["data"]["provider"]["name"]
		for call in events.put_events.call_args_list
		for entry in call.kwargs["Entries"]
	]


def test_older_event_delivered_after_a_newer_one_is_a_noop(settings: Settings, db: Any) -> None:
	events = _events_ok()
	v1 = sqs_message(ingested_event("Older name v1", at=1))
	v2 = sqs_message(ingested_event("Newer name v2", at=2))
	assert _run(settings, events, v2)["batchItemFailures"] == []
	assert _run(settings, events, v1)["batchItemFailures"] == []
	version, _hash, name = _state(db)
	assert (version, name) == (1, "Newer name v2")
	assert _versions(db) == [(1, "Newer name v2")]
	assert _sent_names(events) == ["Newer name v2"]


def test_redelivery_of_the_same_event_changes_nothing(settings: Settings, db: Any) -> None:
	events = _events_ok()
	message = sqs_message(ingested_event("A", at=1, event_id="evt-same"))
	_run(settings, events, message)
	before = _state(db)
	_run(settings, events, message)
	_run(settings, events, message)
	assert _state(db) == before
	assert _versions(db) == [(1, "A")]
	assert query(db, "SELECT count(*) FROM outbox") == [(1,)]
	assert _sent_names(events) == ["A"]


def test_same_content_in_a_newer_event_is_a_hash_noop_that_advances_the_ordering_key(
	settings: Settings, db: Any
) -> None:
	events = _events_ok()
	_run(settings, events, sqs_message(ingested_event("A", at=1)))
	_run(settings, events, sqs_message(ingested_event("A", at=5)))
	assert _versions(db) == [(1, "A")]
	assert _sent_names(events) == ["A"]
	# An event from before the unchanged re-observation can no longer win.
	_run(settings, events, sqs_message(ingested_event("B", at=3)))
	assert _state(db)[2] == "A"
	assert _versions(db) == [(1, "A")]


def test_each_change_writes_a_version_row_and_keeps_history(settings: Settings, db: Any) -> None:
	events = _events_ok()
	for at, name in ((1, "A"), (2, "B"), (3, "A")):
		_run(settings, events, sqs_message(ingested_event(name, at=at)))
	assert _versions(db) == [(1, "A"), (2, "B"), (3, "A")]
	assert _state(db)[0] == 3
	assert _sent_names(events) == ["A", "B", "A"]
	emitted = [c.kwargs["Entries"][0]["Detail"] for c in events.put_events.call_args_list]
	assert [ProviderUpsertedEvent.model_validate_json(e).data.version for e in emitted] == [1, 2, 3]


def test_equal_time_is_ordered_by_event_id(settings: Settings, db: Any) -> None:
	events = _events_ok()
	_run(settings, events, sqs_message(ingested_event("later-id", at=1, event_id="evt-b")))
	_run(settings, events, sqs_message(ingested_event("earlier-id", at=1, event_id="evt-a")))
	assert _state(db)[2] == "later-id"


def test_natural_key_separates_places_of_care(settings: Settings, db: Any) -> None:
	events = _events_ok()
	_run(
		settings,
		events,
		sqs_message(ingested_event("A", at=1, place="P1")),
		sqs_message(ingested_event("A", at=1, place="P2")),
	)
	assert query(db, "SELECT count(*) FROM providers") == [(2,)]


def test_failed_put_events_keeps_the_event_and_redelivery_sends_it(settings: Settings, db: Any) -> None:
	message = sqs_message(ingested_event("A", at=1), message_id="m1")
	broken = MagicMock()
	broken.put_events.side_effect = RuntimeError("EventBridge down")
	assert _run(settings, broken, message)["batchItemFailures"] == [{"itemIdentifier": "m1"}]
	# State is committed, the event is not lost.
	assert _versions(db) == [(1, "A")]
	assert query(db, "SELECT sent_at IS NULL FROM outbox") == [(True,)]

	working = _events_ok()
	assert _run(settings, working, message)["batchItemFailures"] == []
	assert _sent_names(working) == ["A"]
	assert query(db, "SELECT sent_at IS NOT NULL FROM outbox") == [(True,)]

	# Once sent, a further redelivery sends nothing.
	_run(settings, working, message)
	assert _sent_names(working) == ["A"]


def test_partial_eventbridge_failure_is_a_failed_message(settings: Settings, db: Any) -> None:
	partial = MagicMock()
	partial.put_events.return_value = {"FailedEntryCount": 1}
	message = sqs_message(ingested_event("A", at=1), message_id="m1")
	assert _run(settings, partial, message)["batchItemFailures"] == [{"itemIdentifier": "m1"}]
	assert query(db, "SELECT sent_at IS NULL FROM outbox") == [(True,)]


def test_one_bad_message_does_not_fail_its_neighbours(settings: Settings, db: Any) -> None:
	events = _events_ok()
	bad = {"messageId": "bad", "body": "{nope"}
	good = sqs_message(ingested_event("A", at=1), message_id="good")
	assert _run(settings, events, bad, good)["batchItemFailures"] == [{"itemIdentifier": "bad"}]
	assert _versions(db) == [(1, "A")]


def test_emitted_event_carries_the_incoming_trace_id(settings: Settings) -> None:
	events = _events_ok()
	trace_id = "0af7651916cd43dd8448eb211c80319c"
	incoming = f"00-{trace_id}-b7ad6b7169203331-01"
	_run(settings, events, sqs_message(ingested_event("A", at=1, traceparent=incoming)))
	emitted = ProviderUpsertedEvent.model_validate_json(events.put_events.call_args.kwargs["Entries"][0]["Detail"])
	assert emitted.traceparent is not None
	assert emitted.traceparent.split("-")[1] == trace_id
	assert emitted.traceparent != incoming
	assert emitted.data.natural_key == NATURAL_KEY


def test_handler_never_creates_schema(empty_database: Settings) -> None:
	events = _events_ok()
	message = sqs_message(ingested_event("A", at=1), message_id="m1")
	assert _run(empty_database, events, message)["batchItemFailures"] == [{"itemIdentifier": "m1"}]
	conn = connect(empty_database)
	try:
		assert query(conn, "SELECT to_regclass('providers')") == [(None,)]
	finally:
		conn.close()


def test_concurrent_migrators_apply_each_migration_once(empty_database: Settings) -> None:
	results: list[list[str]] = []
	errors: list[BaseException] = []
	barrier = threading.Barrier(6)

	def migrate_once() -> None:
		conn = connect(empty_database)
		try:
			barrier.wait()
			results.append(migrate.apply_migrations(conn))
		except BaseException as exc:
			errors.append(exc)
		finally:
			conn.close()

	threads = [threading.Thread(target=migrate_once) for _ in range(6)]
	for thread in threads:
		thread.start()
	for thread in threads:
		thread.join()
	assert errors == []
	versions = [name for name, _sql in migrate._migration_files()]
	assert sorted(v for applied in results for v in applied) == versions
	conn = connect(empty_database)
	try:
		assert query(conn, "SELECT version FROM schema_migrations ORDER BY version") == [(v,) for v in versions]
	finally:
		conn.close()


def test_failed_migration_rolls_back_and_releases_the_lock(
	empty_database: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
	good = ("0001_a.sql", "CREATE TABLE a (id INT)")
	bad = ("0002_b.sql", "CREATE TABLE b (id INT); SELECT * FROM does_not_exist")
	monkeypatch.setattr(migrate, "_migration_files", lambda: [good, bad])
	conn = connect(empty_database)
	try:
		with pytest.raises(Exception, match=r"."):
			migrate.apply_migrations(conn)
	finally:
		conn.close()
	monkeypatch.setattr(migrate, "_migration_files", lambda: [good])
	conn = connect(empty_database)
	try:
		assert migrate.apply_migrations(conn) == []
		assert query(conn, "SELECT to_regclass('b')") == [(None,)]
	finally:
		conn.close()
