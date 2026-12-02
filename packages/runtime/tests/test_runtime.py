"""Tests for the shared runtime helpers."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from proxyloom_runtime.eventbridge import PutEventsError, put_events_checked
from proxyloom_runtime.telemetry import build_tracer_provider, context_from_traceparent, current_traceparent

TRACE_ID = "0af7651916cd43dd8448eb211c80319c"


def _entries(count: int) -> list[dict[str, str]]:
	return [{"Detail": str(n)} for n in range(count)]


def test_put_events_is_chunked_by_ten_in_order() -> None:
	client = MagicMock()
	client.put_events.return_value = {"FailedEntryCount": 0}
	put_events_checked(client, _entries(25))
	sizes = [len(call.kwargs["Entries"]) for call in client.put_events.call_args_list]
	assert sizes == [10, 10, 5]
	sent = [e["Detail"] for call in client.put_events.call_args_list for e in call.kwargs["Entries"]]
	assert sent == [str(n) for n in range(25)]


def test_no_entries_makes_no_call() -> None:
	client = MagicMock()
	put_events_checked(client, [])
	client.put_events.assert_not_called()


def test_failed_entry_count_raises_and_stops() -> None:
	client = MagicMock()
	client.put_events.return_value = {"FailedEntryCount": 1}
	with pytest.raises(PutEventsError):
		put_events_checked(client, _entries(15))
	assert client.put_events.call_count == 1


def test_traceparent_round_trip_keeps_the_trace_id() -> None:
	tracer = build_tracer_provider("test").get_tracer("test")
	incoming = f"00-{TRACE_ID}-b7ad6b7169203331-01"
	with tracer.start_as_current_span("s", context=context_from_traceparent(incoming)):
		outgoing = current_traceparent()
	assert outgoing is not None
	assert outgoing.split("-")[1] == TRACE_ID
	assert outgoing != incoming


def test_absent_or_malformed_traceparent_yields_no_parent() -> None:
	assert context_from_traceparent(None) is None
	tracer = build_tracer_provider("test").get_tracer("test")
	with tracer.start_as_current_span("s", context=context_from_traceparent("garbage")):
		emitted = current_traceparent()
	assert emitted is not None
	assert emitted.split("-")[1] != TRACE_ID


def test_exporter_is_attached_only_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
	for name in ("OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
		monkeypatch.delenv(name, raising=False)
	assert not build_tracer_provider("x")._active_span_processor._span_processors
	monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
	provider = build_tracer_provider("x")
	assert len(provider._active_span_processor._span_processors) == 1
	provider.shutdown()


def test_connect_maps_a_postgres_dsn_once_for_every_service() -> None:
	from unittest.mock import patch

	from proxyloom_runtime.db import connect

	dsn = MagicMock()
	dsn.hosts.return_value = [{"username": "user%40x", "password": "p%3A", "host": "db", "port": 5433}]
	dsn.query_params.return_value = [("sslmode", "require")]
	dsn.path = "/proxyloom"
	with patch("proxyloom_runtime.db.pg8000.connect", return_value="connection") as pg_connect:
		assert connect(dsn) == "connection"
	assert pg_connect.call_args.kwargs == {
		"user": "user@x",
		"password": "p:",
		"host": "db",
		"port": 5433,
		"database": "proxyloom",
		"ssl_context": True,
	}


def test_contracts_version_reads_the_installed_distribution() -> None:
	from importlib.metadata import version

	from proxyloom_runtime.contracts import contracts_version

	assert contracts_version() == version("proxyloom-contracts")
