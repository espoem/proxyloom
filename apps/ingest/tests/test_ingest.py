"""Tests for the /ingest endpoint through the HTTP seam."""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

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


def _emitted_events(aws: FakeAws) -> list[dict[str, Any]]:
	return [
		json.loads(entry["Detail"]) for call in aws.events.put_events.call_args_list for entry in call.kwargs["Entries"]
	]


def test_health(client: TestClient) -> None:
	assert client.get("/health").status_code == 200


def test_rejects_missing_token(client: TestClient) -> None:
	response = client.post("/ingest", json=[_valid_record()])
	assert response.status_code == 401
	assert response.headers["content-type"].startswith("application/problem+json")


def test_rejects_bad_token(client: TestClient) -> None:
	response = client.post("/ingest", headers={"x-ingest-token": "wrong"}, json=[_valid_record()])
	assert response.status_code == 401


def test_non_ascii_token_is_unauthorized_not_a_server_error(client: TestClient) -> None:
	response = client.post("/ingest", headers={"x-ingest-token": b"caf\xe9"}, json=[_valid_record()])
	assert response.status_code == 401
	assert response.headers["content-type"].startswith("application/problem+json")


def test_empty_expected_token_fails_closed(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(main, "fetch_ingest_token", lambda _s: "")
	assert client.post("/ingest", json=[_valid_record()]).status_code == 401


def test_accepts_valid_batch(client: TestClient, aws: FakeAws) -> None:
	response = client.post("/ingest", headers=AUTH, json=[_valid_record()])
	assert response.status_code == 202
	body = response.json()
	assert body["accepted"] == 1
	assert body["s3_key"].startswith("raw/")
	assert aws.s3.put_object.call_args.kwargs["Key"] == body["s3_key"]
	[detail] = _emitted_events(aws)
	assert detail["type"] == "cz.espoem.proxyloom.provider.record.ingested.v1"
	event = CloudEvent[ProviderRecord].model_validate(detail)
	assert event.data.place_of_care_id == "P1"


def test_accepts_batch_object_shape(client: TestClient) -> None:
	response = client.post("/ingest", headers=AUTH, json={"records": [_valid_record()]})
	assert response.status_code == 202
	assert response.json()["accepted"] == 1


def test_batch_events_are_ordered_by_position(client: TestClient, aws: FakeAws) -> None:
	records = [_valid_record(f"P{n}") for n in range(25)]
	assert client.post("/ingest", headers=AUTH, json=records).status_code == 202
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
	response = client.post("/ingest", headers=AUTH, json=[bad])
	assert response.status_code == 400
	body = response.json()
	assert body["detail"] == PROBLEM_DETAIL
	assert "00000000" not in json.dumps(body)


HOSTILE_ENVELOPES: list[tuple[str, bytes]] = [
	("empty body", b""),
	("not json", b"{not json"),
	("invalid utf-8", b'[{"name": "\xff\xfe"}]'),
	("json null", b"null"),
	("json number", b"42"),
	("json string", b'"records"'),
	("empty object", b"{}"),
	("empty array", b"[]"),
	("empty records", b'{"records": []}'),
	("records not a list", b'{"records": {"a": 1}}'),
	("extra top-level key", json.dumps({"records": [_valid_record()], "admin": True}).encode()),
	("array of null", b"[null]"),
	("array of arrays", b"[[]]"),
	("nan literal", b'[{"ico": NaN}]'),
	("too many records", json.dumps([_valid_record(f"P{n}") for n in range(MAX_RECORDS + 1)]).encode()),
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
	assert client.post("/ingest", headers=AUTH, json=[bad]).status_code == 400


def test_oversized_body_gets_413_before_parsing(client: TestClient, aws: FakeAws) -> None:
	big = _valid_record()
	big["name"] = "x" * 2_000_000
	response = client.post("/ingest", headers=AUTH, json=[big])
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
	raw = json.dumps([_valid_record()]).encode()
	monkeypatch.setattr(main.settings, "max_body_bytes", len(raw))
	assert client.post("/ingest", headers=AUTH, content=raw).status_code == 202
	monkeypatch.setattr(main.settings, "max_body_bytes", len(raw) - 1)
	assert client.post("/ingest", headers=AUTH, content=raw).status_code == 413


def test_rate_limit_before_auth(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	assert client.post("/ingest", json=[_valid_record()]).status_code == 401
	response = client.post("/ingest", json=[_valid_record()])
	assert response.status_code == 429
	assert response.headers["content-type"].startswith("application/problem+json")


def test_client_controlled_forwarded_for_cannot_dodge_the_rate_limit(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	first = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "1.2.3.4"}, json=[_valid_record()])
	second = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "9.8.7.6"}, json=[_valid_record()])
	assert (first.status_code, second.status_code) == (202, 429)


def test_trusted_proxy_uses_the_entry_it_appended_not_the_client_supplied_ones(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	monkeypatch.setattr(main.settings, "trusted_proxy_hops", 1)
	one = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "6.6.6.6, 10.0.0.1"}, json=[_valid_record()])
	spoofed = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "7.7.7.7, 10.0.0.1"}, json=[_valid_record()])
	other = client.post("/ingest", headers={**AUTH, "x-forwarded-for": "7.7.7.7, 10.0.0.2"}, json=[_valid_record()])
	assert (one.status_code, spoofed.status_code, other.status_code) == (202, 429, 202)


def test_trusted_proxy_without_a_forwarded_entry_falls_back_to_the_peer(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	monkeypatch.setattr(main.settings, "trusted_proxy_hops", 2)
	assert (
		client.post("/ingest", headers={**AUTH, "x-forwarded-for": "1.1.1.1"}, json=[_valid_record()]).status_code
		== 202
	)
	assert (
		client.post("/ingest", headers={**AUTH, "x-forwarded-for": "2.2.2.2"}, json=[_valid_record()]).status_code
		== 429
	)


def test_s3_failure_is_a_fixed_500(client: TestClient, aws: FakeAws) -> None:
	aws.s3.put_object.side_effect = RuntimeError("secret internal detail")
	response = client.post("/ingest", headers=AUTH, json=[_valid_record()])
	assert response.status_code == 500
	assert "secret internal detail" not in response.text
	aws.events.put_events.assert_not_called()


def test_eventbridge_exception_is_a_fixed_500(client: TestClient, aws: FakeAws) -> None:
	aws.events.put_events.side_effect = RuntimeError("secret internal detail")
	response = client.post("/ingest", headers=AUTH, json=[_valid_record()])
	assert response.status_code == 500
	assert "secret internal detail" not in response.text


def test_eventbridge_partial_failure_is_not_reported_as_accepted(client: TestClient, aws: FakeAws) -> None:
	aws.events.put_events.return_value = {"FailedEntryCount": 1}
	assert client.post("/ingest", headers=AUTH, json=[_valid_record()]).status_code == 500


TRACE_ID = "0af7651916cd43dd8448eb211c80319c"


def test_incoming_trace_is_continued_on_the_emitted_cloudevent(client: TestClient, aws: FakeAws) -> None:
	incoming = f"00-{TRACE_ID}-b7ad6b7169203331-01"
	response = client.post("/ingest", headers={**AUTH, "traceparent": incoming}, json=[_valid_record()])
	assert response.status_code == 202
	[detail] = _emitted_events(aws)
	version, trace_id, parent_id, flags = detail["traceparent"].split("-")
	assert (version, trace_id) == ("00", TRACE_ID)
	assert parent_id != "b7ad6b7169203331"  # the ingest span is a child, not a copy
	assert flags == "01"


def test_a_request_without_trace_context_starts_a_trace(client: TestClient, aws: FakeAws) -> None:
	assert client.post("/ingest", headers=AUTH, json=[_valid_record()]).status_code == 202
	[detail] = _emitted_events(aws)
	CloudEvent[ProviderRecord].model_validate(detail)
	assert detail["traceparent"] is not None


def test_a_malformed_traceparent_does_not_break_ingest(client: TestClient, aws: FakeAws) -> None:
	response = client.post("/ingest", headers={**AUTH, "traceparent": "garbage"}, json=[_valid_record()])
	assert response.status_code == 202
	[detail] = _emitted_events(aws)
	assert detail["traceparent"] != "garbage"


def test_shutdown_flushes_telemetry(aws: FakeAws, monkeypatch: pytest.MonkeyPatch) -> None:
	shutdown = MagicMock()
	monkeypatch.setattr(main.tracer_provider, "shutdown", shutdown)
	with TestClient(main.app) as lifespan_client:
		assert lifespan_client.get("/health").status_code == 200
		shutdown.assert_not_called()
	shutdown.assert_called_once()
