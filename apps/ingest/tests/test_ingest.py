"""Tests for the /ingest endpoint through the HTTP seam."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_ingest import main
from proxyloom_ingest.schemas import MAX_RECORDS

from .conftest import FakeAws

AUTH = {"x-ingest-token": "secret-token"}
PROBLEM_DETAIL = "The request body is not a valid batch of provider records."


def _valid_record(place: str = "P1") -> dict[str, Any]:
	return {
		"ico": "27082512",
		"place_of_care_id": place,
		"name": "Nemocnice",
		"provider_type": "nemocnice",
		"specialties": ["interní"],
		"address": {
			"region": "Hlavní město Praha",
			"district": "Praha",
			"municipality": "Praha",
			"postal_code": "15000",
		},
	}


CRAWLED_AT = "2026-11-29T10:00:00+00:00"


def _batch(records: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
	return {"crawled_at": CRAWLED_AT, "records": records, **extra}


def _emitted_events(aws: FakeAws) -> list[dict[str, Any]]:
	return [
		json.loads(entry["Detail"]) for call in aws.events.put_events.call_args_list for entry in call.kwargs["Entries"]
	]


def test_health(client: TestClient) -> None:
	assert client.get("/health").status_code == 200


@pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json"])
def test_serves_no_interactive_docs_or_schema(client: TestClient, path: str) -> None:
	assert client.get(path).status_code == 404


def test_rejects_missing_token(client: TestClient) -> None:
	response = client.post("/ingest", json=_batch([_valid_record()]))
	assert response.status_code == 401
	assert response.headers["content-type"].startswith("application/problem+json")


def test_rejects_bad_token(client: TestClient) -> None:
	response = client.post("/ingest", headers={"x-ingest-token": "wrong"}, json=_batch([_valid_record()]))
	assert response.status_code == 401


def test_non_ascii_token_is_unauthorized_not_a_server_error(client: TestClient) -> None:
	response = client.post("/ingest", headers={"x-ingest-token": b"caf\xe9"}, json=_batch([_valid_record()]))
	assert response.status_code == 401
	assert response.headers["content-type"].startswith("application/problem+json")


def test_empty_expected_token_fails_closed(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(main, "fetch_ingest_token", lambda _s: "")
	assert client.post("/ingest", json=_batch([_valid_record()])).status_code == 401


def test_accepts_valid_batch(client: TestClient, aws: FakeAws) -> None:
	response = client.post("/ingest", headers=AUTH, json=_batch([_valid_record()]))
	assert response.status_code == 202
	body = response.json()
	assert body["accepted"] == 1
	assert body["s3_key"].startswith("raw/")
	assert aws.s3.put_object.call_args.kwargs["Key"] == body["s3_key"]
	[detail] = _emitted_events(aws)
	assert detail["type"] == "cz.espoem.proxyloom.provider.record.ingested.v1"
	[entry] = [e for call in aws.events.put_events.call_args_list for e in call.kwargs["Entries"]]
	assert entry["DetailType"] == detail["type"]
	event = CloudEvent[ProviderRecord].model_validate(detail)
	assert event.data.place_of_care_id == "P1"


def test_accepts_batch_object_shape(client: TestClient) -> None:
	response = client.post("/ingest", headers=AUTH, json=_batch([_valid_record()], sequence_start=5))
	assert response.status_code == 202
	assert response.json()["accepted"] == 1


def test_batch_events_are_ordered_by_position(client: TestClient, aws: FakeAws) -> None:
	records = [_valid_record(f"P{n}") for n in range(25)]
	assert client.post("/ingest", headers=AUTH, json=_batch(records)).status_code == 202
	events = _emitted_events(aws)
	assert [e["data"]["place_of_care_id"] for e in events] == [f"P{n}" for n in range(25)]
	assert len({e["time"] for e in events}) == 1
	ids = [e["id"] for e in events]
	assert ids == sorted(ids)
	# EventBridge accepts 10 entries per call.
	assert [len(call.kwargs["Entries"]) for call in aws.events.put_events.call_args_list] == [10, 10, 5]


def test_rejects_invalid_record_with_fixed_text(client: TestClient) -> None:
	bad = _valid_record()
	bad["ico"] = "00000000"
	response = client.post("/ingest", headers=AUTH, json=_batch([bad]))
	assert response.status_code == 400
	body = response.json()
	assert body["detail"] == PROBLEM_DETAIL
	assert "00000000" not in json.dumps(body)


def _body(**overrides: Any) -> bytes:
	payload = {**_batch([_valid_record()]), **overrides}
	return json.dumps({k: v for k, v in payload.items() if v is not ABSENT}).encode()


ABSENT = object()

HOSTILE_ENVELOPES: list[tuple[str, bytes]] = [
	("empty body", b""),
	("not json", b"{not json"),
	("invalid utf-8", b'[{"name": "\xff\xfe"}]'),
	("json null", b"null"),
	("json number", b"42"),
	("json string", b'"records"'),
	("bare array without a crawl time", json.dumps([_valid_record()]).encode()),
	("empty object", b"{}"),
	("empty array", b"[]"),
	("empty records", _body(records=[])),
	("records not a list", _body(records={"a": 1})),
	("extra top-level key", _body(admin=True)),
	("missing crawled_at", _body(crawled_at=ABSENT)),
	("naive crawled_at", _body(crawled_at="2026-11-29T10:00:00")),
	("crawled_at not a date", _body(crawled_at="yesterday")),
	("crawled_at far in the future", _body(crawled_at="2999-01-01T00:00:00+00:00")),
	("negative sequence_start", _body(sequence_start=-1)),
	("huge sequence_start", _body(sequence_start=10**12)),
	("array of null", _body(records=[None])),
	("array of arrays", _body(records=[[]])),
	("nan literal", b'{"crawled_at": "' + CRAWLED_AT.encode() + b'", "records": [{"ico": NaN}]}'),
	("too many records", _body(records=[_valid_record(f"P{n}") for n in range(MAX_RECORDS + 1)])),
]


@pytest.mark.parametrize(("label", "payload"), HOSTILE_ENVELOPES, ids=[label for label, _ in HOSTILE_ENVELOPES])
def test_hostile_envelopes_get_fixed_problem(client: TestClient, aws: FakeAws, label: str, payload: bytes) -> None:
	response = client.post("/ingest", headers={**AUTH, "content-type": "application/json"}, content=payload)
	assert response.status_code == 400, label
	assert response.headers["content-type"].startswith("application/problem+json")
	assert response.json()["detail"] == PROBLEM_DETAIL
	aws.s3.put_object.assert_not_called()
	aws.events.put_events.assert_not_called()


@pytest.mark.parametrize(
	"value",
	["x\x01y", "x\x7fy", "x\x85y", "   ", "x\ny\n", "a" * 0],
	ids=["c0", "del", "c1", "whitespace-only", "newlines", "empty"],
)
def test_rejects_hostile_name_values(client: TestClient, value: str) -> None:
	bad = _valid_record()
	bad["name"] = value
	assert client.post("/ingest", headers=AUTH, json=_batch([bad])).status_code == 400


def test_oversized_body_gets_413_before_parsing(client: TestClient, aws: FakeAws) -> None:
	big = _valid_record()
	big["name"] = "x" * 2_000_000
	response = client.post("/ingest", headers=AUTH, json=_batch([big]))
	assert response.status_code == 413
	assert response.headers["content-type"].startswith("application/problem+json")
	assert response.json()["detail"] == "The request body exceeds the size limit."
	aws.s3.put_object.assert_not_called()


def test_streamed_body_without_content_length_is_capped(client: TestClient, aws: FakeAws) -> None:
	def chunks() -> Iterator[bytes]:
		yield b"["
		for _ in range(40):
			yield b" " * 10_000

	response = client.post("/ingest", headers=AUTH, content=chunks())
	assert response.status_code == 413
	aws.s3.put_object.assert_not_called()


def test_oversized_body_is_refused_by_the_declared_length(client: TestClient) -> None:
	response = client.post("/ingest", headers={**AUTH, "content-length": "99999999999999999999999"}, content=b"[]")
	assert response.status_code == 413


def test_body_at_the_limit_is_still_parsed(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	raw = _body()
	monkeypatch.setattr(main.settings, "max_body_bytes", len(raw))
	assert client.post("/ingest", headers=AUTH, content=raw).status_code == 202
	monkeypatch.setattr(main.settings, "max_body_bytes", len(raw) - 1)
	assert client.post("/ingest", headers=AUTH, content=raw).status_code == 413


def test_rate_limit_before_auth(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	assert client.post("/ingest", json=_batch([_valid_record()])).status_code == 401
	response = client.post("/ingest", json=_batch([_valid_record()]))
	assert response.status_code == 429
	assert response.headers["content-type"].startswith("application/problem+json")


def test_client_controlled_forwarded_for_cannot_dodge_the_rate_limit(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	first = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "1.2.3.4"}, json=_batch([_valid_record()]))
	second = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "9.8.7.6"}, json=_batch([_valid_record()]))
	assert (first.status_code, second.status_code) == (202, 429)


def test_trusted_proxy_uses_the_entry_it_appended_not_the_client_supplied_ones(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	monkeypatch.setattr(main.settings, "trusted_proxy_hops", 1)
	one = client.post(
		"/ingest", headers={**AUTH, "x-forwarded-for": "6.6.6.6, 10.0.0.1"}, json=_batch([_valid_record()])
	)
	spoofed = client.post(
		"/ingest", headers={**AUTH, "x-forwarded-for": "7.7.7.7, 10.0.0.1"}, json=_batch([_valid_record()])
	)
	other = client.post(
		"/ingest", headers={**AUTH, "x-forwarded-for": "7.7.7.7, 10.0.0.2"}, json=_batch([_valid_record()])
	)
	assert (one.status_code, spoofed.status_code, other.status_code) == (202, 429, 202)


def test_trusted_proxy_without_a_forwarded_entry_falls_back_to_the_peer(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	monkeypatch.setattr(main.settings, "trusted_proxy_hops", 2)
	assert (
		client.post(
			"/ingest", headers={**AUTH, "x-forwarded-for": "1.1.1.1"}, json=_batch([_valid_record()])
		).status_code
		== 202
	)
	assert (
		client.post(
			"/ingest", headers={**AUTH, "x-forwarded-for": "2.2.2.2"}, json=_batch([_valid_record()])
		).status_code
		== 429
	)


def test_s3_failure_is_a_fixed_500(client: TestClient, aws: FakeAws) -> None:
	aws.s3.put_object.side_effect = RuntimeError("secret internal detail")
	response = client.post("/ingest", headers=AUTH, json=_batch([_valid_record()]))
	assert response.status_code == 500
	assert "secret internal detail" not in response.text
	aws.events.put_events.assert_not_called()


def test_eventbridge_exception_is_a_fixed_500(client: TestClient, aws: FakeAws) -> None:
	aws.events.put_events.side_effect = RuntimeError("secret internal detail")
	response = client.post("/ingest", headers=AUTH, json=_batch([_valid_record()]))
	assert response.status_code == 500
	assert "secret internal detail" not in response.text


def test_eventbridge_partial_failure_is_not_reported_as_accepted(client: TestClient, aws: FakeAws) -> None:
	aws.events.put_events.return_value = {"FailedEntryCount": 1}
	assert client.post("/ingest", headers=AUTH, json=_batch([_valid_record()])).status_code == 500


TRACE_ID = "0af7651916cd43dd8448eb211c80319c"


def test_incoming_trace_is_continued_on_the_emitted_cloudevent(client: TestClient, aws: FakeAws) -> None:
	incoming = f"00-{TRACE_ID}-b7ad6b7169203331-01"
	response = client.post("/ingest", headers={**AUTH, "traceparent": incoming}, json=_batch([_valid_record()]))
	assert response.status_code == 202
	[detail] = _emitted_events(aws)
	version, trace_id, parent_id, flags = detail["traceparent"].split("-")
	assert (version, trace_id) == ("00", TRACE_ID)
	assert parent_id != "b7ad6b7169203331"  # the ingest span is a child, not a copy
	assert flags == "01"


def test_a_request_without_trace_context_starts_a_trace(client: TestClient, aws: FakeAws) -> None:
	assert client.post("/ingest", headers=AUTH, json=_batch([_valid_record()])).status_code == 202
	[detail] = _emitted_events(aws)
	CloudEvent[ProviderRecord].model_validate(detail)
	assert detail["traceparent"] is not None


TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
SPAN_ID = "00f067aa0ba902b7"
# (label, traceparent header, whether the emitted event continues the caller's trace). The expectations are the W3C
# Trace Context rules the propagator implements: anything it cannot parse starts a new trace.
TRACEPARENT_CASES = [
	("garbage", "garbage", False),
	("forbidden version ff", f"ff-{TRACE_ID}-{SPAN_ID}-01", False),
	("all-zero trace id", f"00-{'0' * 32}-{SPAN_ID}-01", False),
	("all-zero parent id", f"00-{TRACE_ID}-{'0' * 16}-01", False),
	("uppercase hex", f"00-{TRACE_ID.upper()}-{SPAN_ID.upper()}-01", False),
	("trailing dash", f"00-{TRACE_ID}-{SPAN_ID}-01-", False),
	("version 00 with an extra field", f"00-{TRACE_ID}-{SPAN_ID}-01-extra", False),
	("100 kB of hex", "00-" + "a" * 100_000, False),
	("script in the trace id", f"00-<script>alert(1)</script>-{SPAN_ID}-01", False),
	("valid", f"00-{TRACE_ID}-{SPAN_ID}-01", True),
	("future version with an extra field", f"01-{TRACE_ID}-{SPAN_ID}-01-extra", True),
	("unsampled flags", f"00-{TRACE_ID}-{SPAN_ID}-00", True),
]
TRACEPARENT_SHAPE = re.compile(r"^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$")


@pytest.mark.parametrize(
	("label", "value", "continues"), TRACEPARENT_CASES, ids=[label for label, _, _ in TRACEPARENT_CASES]
)
def test_a_caller_traceparent_is_continued_or_replaced_exactly(
	client: TestClient, aws: FakeAws, label: str, value: str, continues: bool
) -> None:
	response = client.post("/ingest", headers={**AUTH, "traceparent": value}, json=_batch([_valid_record()]))
	assert response.status_code == 202, label
	[detail] = _emitted_events(aws)
	assert TRACEPARENT_SHAPE.match(detail["traceparent"]), label
	emitted_trace = detail["traceparent"].split("-")[1]
	if continues:
		assert emitted_trace == TRACE_ID, label
	else:
		assert emitted_trace != TRACE_ID, label
	assert detail["traceparent"] != value, label


@pytest.fixture
def ingest_spans() -> Iterator[InMemorySpanExporter]:
	exporter = InMemorySpanExporter()
	processor = SimpleSpanProcessor(exporter)
	main.tracer_provider.add_span_processor(processor)
	yield exporter
	# The processor list of a provider has no removal API; an exporter that is shut down simply stops recording.
	exporter.shutdown()


def _server_spans(exporter: InMemorySpanExporter) -> list[Any]:
	return [span for span in exporter.get_finished_spans() if span.kind.name == "SERVER"]


def test_an_unauthenticated_caller_does_not_pick_the_trace(
	client: TestClient, aws: FakeAws, ingest_spans: InMemorySpanExporter
) -> None:
	for headers in ({}, {"x-ingest-token": "wrong"}):
		response = client.post(
			"/ingest", headers={**headers, "traceparent": f"00-{TRACE_ID}-{SPAN_ID}-01"}, json=_batch([_valid_record()])
		)
		assert response.status_code == 401
	servers = _server_spans(ingest_spans)
	assert len(servers) == 2
	for span in servers:
		assert span.parent is None
		assert format(span.context.trace_id, "032x") != TRACE_ID


def test_an_authenticated_caller_still_continues_its_trace(
	client: TestClient, aws: FakeAws, ingest_spans: InMemorySpanExporter
) -> None:
	client.post(
		"/ingest", headers={**AUTH, "traceparent": f"00-{TRACE_ID}-{SPAN_ID}-01"}, json=_batch([_valid_record()])
	)
	[span] = _server_spans(ingest_spans)
	assert format(span.context.trace_id, "032x") == TRACE_ID
	assert span.parent is not None
	assert format(span.parent.span_id, "016x") == SPAN_ID


def test_shutdown_flushes_telemetry(aws: FakeAws, monkeypatch: pytest.MonkeyPatch) -> None:
	shutdown = MagicMock()
	monkeypatch.setattr(main.tracer_provider, "shutdown", shutdown)
	with TestClient(main.app) as lifespan_client:
		assert lifespan_client.get("/health").status_code == 200
		shutdown.assert_not_called()
	shutdown.assert_called_once()


def test_event_ordering_key_comes_from_the_producer_not_this_instances_clock(
	client: TestClient, aws: FakeAws, monkeypatch: pytest.MonkeyPatch
) -> None:
	"""Skew: instances whose wall clocks differ by minutes stamp the same producer key."""
	fixed = datetime(2026, 11, 29, 10, 0, tzinfo=UTC)

	def post_with_clock(offset: timedelta, **extra: Any) -> list[dict[str, Any]]:
		class SkewedDatetime(datetime):
			@classmethod
			def now(cls, tz: Any = None) -> SkewedDatetime:
				return cls.fromtimestamp((fixed + offset).timestamp(), tz)

		monkeypatch.setattr(main, "datetime", SkewedDatetime)
		aws.events.reset_mock()
		assert client.post("/ingest", headers=AUTH, json=_batch([_valid_record()], **extra)).status_code == 202
		return _emitted_events(aws)

	[ahead] = post_with_clock(timedelta(minutes=5))
	[behind] = post_with_clock(timedelta(minutes=-5))
	assert ahead["time"] == behind["time"] == "2026-11-29T10:00:00Z"
	assert ahead["id"] == behind["id"]


def test_position_is_part_of_the_key_and_batches_can_continue_a_run(client: TestClient, aws: FakeAws) -> None:
	first = [_valid_record(f"A{n}") for n in range(3)]
	second = [_valid_record(f"B{n}") for n in range(2)]
	assert client.post("/ingest", headers=AUTH, json=_batch(first)).status_code == 202
	assert client.post("/ingest", headers=AUTH, json=_batch(second, sequence_start=3)).status_code == 202
	events = _emitted_events(aws)
	ids = [e["id"] for e in events]
	assert [i.split("-")[0] for i in ids] == [
		"000000000000",
		"000000000001",
		"000000000002",
		"000000000003",
		"000000000004",
	]
	assert ids == sorted(ids)
	assert {e["time"] for e in events} == {"2026-11-29T10:00:00Z"}


def test_a_crawl_time_slightly_ahead_of_this_clock_is_tolerated(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	soon = (datetime.now(UTC) + timedelta(seconds=60)).isoformat()
	assert client.post("/ingest", headers=AUTH, json=_batch([_valid_record()], crawled_at=soon)).status_code == 202
	monkeypatch.setattr(main.settings, "max_clock_skew_seconds", 0)
	assert client.post("/ingest", headers=AUTH, json=_batch([_valid_record()], crawled_at=soon)).status_code == 400


def _call_from(client: TestClient, peer: str) -> int:
	status_code: int = client.post(
		"/ingest", headers={"x-forwarded-for": peer}, json=_batch([_valid_record()])
	).status_code
	return status_code


def test_idle_callers_leave_no_rate_limit_state(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(main.settings, "trusted_proxy_hops", 1)
	clock = [1_000.0]
	monkeypatch.setattr(main, "time", SimpleNamespace(monotonic=lambda: clock[0]))
	monkeypatch.setattr(main, "MAX_RATE_BUCKETS", 3)
	for peer in ("1.1.1.1", "2.2.2.2", "3.3.3.3"):
		_call_from(client, peer)
	assert len(main._rate_buckets) == 3
	clock[0] += main.RATE_WINDOW_SECONDS + 1
	# At the cap, the next new caller first evicts every idle bucket.
	_call_from(client, "4.4.4.4")
	assert list(main._rate_buckets) == ["4.4.4.4"]


def test_minted_callers_cannot_grow_the_rate_limit_map_past_its_cap(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "trusted_proxy_hops", 1)
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 2)
	monkeypatch.setattr(main, "MAX_RATE_BUCKETS", 3)
	statuses = [_call_from(client, f"10.0.0.{n}") for n in range(10)]
	assert len(main._rate_buckets) <= 4  # the cap plus the shared overflow bucket
	# Callers past the cap share one bucket, so they are limited together instead of each getting a fresh allowance.
	assert statuses[:3] == [401, 401, 401]
	assert statuses[3:].count(429) >= 5


def test_a_batch_in_the_shape_the_actor_sink_sends_is_accepted() -> None:
	"""The Actor sink writes `crawled_at` with Date.toISOString() (milliseconds and Z); the contract takes it."""
	from proxyloom_ingest.schemas import IngestBatch

	batch = IngestBatch.model_validate_json(
		'{"crawled_at":"2026-12-04T10:00:00.000Z","sequence_start":100,"records":['
		'{"ico":"27082512","place_of_care_id":"P1","name":"Nemocnice","provider_type":"nemocnice",'
		'"specialties":["interní"],"address":{"region":"Hlavní město Praha","district":"Praha",'
		'"municipality":"Praha","postal_code":"15000"}}]}'
	)
	assert batch.sequence_start == 100
	assert batch.crawled_at.utcoffset() is not None
