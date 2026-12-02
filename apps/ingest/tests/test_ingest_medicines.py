"""Tests for the /ingest/medicines endpoint (EMA) through the HTTP seam."""

from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.medicine import MedicineRecord
from proxyloom_ingest import main
from proxyloom_ingest.schemas import MAX_RECORDS

from .conftest import FakeAws

AUTH = {"x-ingest-token": "secret-token"}
PATH = "/ingest/medicines"
MEDICINE_PROBLEM_DETAIL = "The request body is not a valid batch of medicine records."
CRAWLED_AT = "2026-11-29T10:00:00+00:00"


def _medicine(product_number: str = "EMEA/H/C/004174") -> dict[str, Any]:
	return {
		"product_number": product_number,
		"name": "Ozempic",
		"active_substance": "semaglutide",
		"authorisation_status": "authorised",
		"marketing_authorisation_holder": "Novo Nordisk A/S",
		"epar_url": "https://www.ema.europa.eu/en/medicines/human/EPAR/ozempic",
		"acknowledgement": {
			"source": "ema",
			"licence": "EMA legal notice",
			"notice_url": "https://www.ema.europa.eu/en/about-us/legal-notice",
			"credited_to": "European Medicines Agency",
		},
	}


def _batch(records: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
	return {"crawled_at": CRAWLED_AT, "records": records, **extra}


def _entries(aws: FakeAws) -> list[dict[str, Any]]:
	return [entry for call in aws.events.put_events.call_args_list for entry in call.kwargs["Entries"]]


def test_accepts_an_ema_batch_and_emits_one_medicine_event_per_record(client: TestClient, aws: FakeAws) -> None:
	records = [_medicine("EMEA/H/C/004174"), _medicine("EMEA/H/C/000001")]
	response = client.post(PATH, headers=AUTH, json=_batch(records))
	assert response.status_code == 202
	assert response.json()["accepted"] == 2
	assert aws.s3.put_object.call_args.kwargs["Key"] == response.json()["s3_key"]
	entries = _entries(aws)
	assert {entry["DetailType"] for entry in entries} == {"cz.espoem.proxyloom.medicine.record.ingested.v1"}
	assert {entry["Source"] for entry in entries} == {"cz.espoem.proxyloom.ingest"}
	events = [CloudEvent[MedicineRecord].model_validate(json.loads(entry["Detail"])) for entry in entries]
	assert [event.data.product_number for event in events] == ["EMEA/H/C/004174", "EMEA/H/C/000001"]
	assert {event.type for event in events} == {"cz.espoem.proxyloom.medicine.record.ingested.v1"}
	assert {event.data.acknowledgement.credited_to for event in events} == {"European Medicines Agency"}
	ids = [event.id for event in events]
	assert ids == sorted(ids)


def test_the_provider_route_refuses_an_ema_batch_and_the_other_way_round(client: TestClient, aws: FakeAws) -> None:
	assert client.post("/ingest", headers=AUTH, json=_batch([_medicine()])).status_code == 400
	provider = {
		"ico": "27082512",
		"place_of_care_id": "P1",
		"name": "Nemocnice",
		"provider_type": "nemocnice",
		"specialties": ["interní"],
		"address": {"region": "r", "district": "d", "municipality": "m", "postal_code": "15000"},
	}
	assert client.post(PATH, headers=AUTH, json=_batch([provider])).status_code == 400
	aws.events.put_events.assert_not_called()


def test_authentication_comes_before_anything_else(client: TestClient, aws: FakeAws) -> None:
	assert client.post(PATH, json=_batch([_medicine()])).status_code == 401
	assert client.post(PATH, headers={"x-ingest-token": "wrong"}, json=_batch([_medicine()])).status_code == 401
	aws.s3.put_object.assert_not_called()


@pytest.mark.parametrize(
	("label", "mutate"),
	[
		("trailing newline", lambda r: r.update(product_number="EMEA/H/C/004174\n")),
		("all-zero id", lambda r: r.update(product_number="EMEA/H/C/000000")),
		("control character in the name", lambda r: r.update(name="Oz\x01empic")),
		("C1 control in the name", lambda r: r.update(name="Oz\x85empic")),
		("DEL in the name", lambda r: r.update(name="Oz\x7fempic")),
		("last C1 control in the name", lambda r: r.update(name="Oz\x9fempic")),
		("too many therapeutic areas", lambda r: r.update(therapeutic_areas=[f"Area {n}" for n in range(51)])),
		("invalid ATC code", lambda r: r.update(atc_code="BAD")),
		("epar url without a host", lambda r: r.update(epar_url="https:///")),
		("epar url with a port above 65535", lambda r: r.update(epar_url="https://example.com:65536/a")),
		("empty acknowledgement", lambda r: r.update(acknowledgement={})),
		("acknowledgement without a licence", lambda r: r["acknowledgement"].pop("licence")),
		("whitespace-only name", lambda r: r.update(name="   ")),
		("name over the limit", lambda r: r.update(name="a" * 501)),
		("unknown status", lambda r: r.update(authorisation_status="pending")),
		("impossible date", lambda r: r.update(authorised_on="2025-02-29")),
		("javascript URL", lambda r: r.update(epar_url="javascript:alert(1)")),
		("missing acknowledgement", lambda r: r.pop("acknowledgement")),
		("acknowledgement of the other source", lambda r: r["acknowledgement"].update(source="nrpzs")),
		("unknown field", lambda r: r.update(price="1")),
	],
)
def test_hostile_records_get_the_fixed_problem_and_emit_nothing(
	client: TestClient, aws: FakeAws, label: str, mutate: Any
) -> None:
	record = _medicine()
	mutate(record)
	response = client.post(PATH, headers=AUTH, json=_batch([record]))
	assert response.status_code == 400, label
	assert response.headers["content-type"].startswith("application/problem+json")
	assert response.json()["detail"] == MEDICINE_PROBLEM_DETAIL
	assert "EMEA" not in response.text
	aws.events.put_events.assert_not_called()


def test_a_batch_over_the_record_limit_is_refused(client: TestClient) -> None:
	records = [_medicine() for _ in range(MAX_RECORDS + 1)]
	assert client.post(PATH, headers=AUTH, json=_batch(records)).status_code == 400


def test_an_empty_batch_is_refused(client: TestClient) -> None:
	assert client.post(PATH, headers=AUTH, json=_batch([])).status_code == 400


def test_a_crawl_time_without_a_timezone_or_far_ahead_is_refused(client: TestClient) -> None:
	assert (
		client.post(PATH, headers=AUTH, json={**_batch([_medicine()]), "crawled_at": "2026-11-29T10:00:00"}).status_code
		== 400
	)
	assert (
		client.post(
			PATH, headers=AUTH, json={**_batch([_medicine()]), "crawled_at": "2999-01-01T00:00:00Z"}
		).status_code
		== 400
	)


def test_oversized_body_gets_413_before_parsing(
	client: TestClient, aws: FakeAws, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "max_body_bytes", 100)
	response = client.post(PATH, headers=AUTH, json=_batch([_medicine()]))
	assert response.status_code == 413
	aws.s3.put_object.assert_not_called()


def test_the_ema_route_is_rate_limited_before_authentication(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 2)
	statuses = [client.post(PATH, json=_batch([_medicine()])).status_code for _ in range(4)]
	assert statuses == [401, 401, 429, 429]


def test_both_routes_share_one_rate_limit_bucket_per_caller(
	client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 2)
	assert client.post("/ingest", json={}).status_code == 401
	assert client.post(PATH, json={}).status_code == 401
	assert client.post(PATH, json={}).status_code == 429
	assert client.post("/ingest", json={}).status_code == 429


def test_failures_are_fixed_500s_without_details(client: TestClient, aws: FakeAws) -> None:
	aws.s3.put_object.side_effect = RuntimeError("secret-bucket-name")
	response = client.post(PATH, headers=AUTH, json=_batch([_medicine()]))
	assert response.status_code == 500
	assert "secret-bucket-name" not in response.text
	aws.s3.put_object.side_effect = None
	aws.events.put_events.return_value = {"FailedEntryCount": 1, "Entries": [{"ErrorMessage": "secret-detail"}]}
	response = client.post(PATH, headers=AUTH, json=_batch([_medicine()]))
	assert response.status_code == 500
	assert "secret-detail" not in response.text


def test_the_event_ordering_key_comes_from_the_producer(client: TestClient, aws: FakeAws) -> None:
	assert client.post(PATH, headers=AUTH, json=_batch([_medicine()], sequence_start=7)).status_code == 202
	[entry] = _entries(aws)
	event = json.loads(entry["Detail"])
	assert event["id"].startswith("000000000007-")
	assert event["time"].startswith("2026-11-29T10:00:00")


def test_a_malformed_content_length_names_the_records_of_its_own_route(client: TestClient) -> None:
	headers = {**AUTH, "content-length": "abc"}
	medicines = client.post(PATH, headers=headers, content=b"{}")
	providers = client.post("/ingest", headers=headers, content=b"{}")
	assert (medicines.status_code, providers.status_code) == (400, 400)
	assert medicines.json()["detail"] == MEDICINE_PROBLEM_DETAIL
	assert "provider" in providers.json()["detail"]


@pytest.mark.parametrize("scheme", ["Bearer", "bearer", "BEARER", "bEaReR"])
def test_the_bearer_scheme_is_case_insensitive(client: TestClient, scheme: str) -> None:
	response = client.post(PATH, headers={"authorization": f"{scheme} secret-token"}, json=_batch([_medicine()]))
	assert response.status_code == 202


@pytest.mark.parametrize(
	"header", ["Basic secret-token", "Bearer", "Bearer wrong", "secret-token", "Bearersecret-token"]
)
def test_other_authorization_values_are_refused(client: TestClient, header: str) -> None:
	assert client.post(PATH, headers={"authorization": header}, json=_batch([_medicine()])).status_code == 401


@pytest.mark.parametrize("path", [PATH, "/ingest"])
@pytest.mark.parametrize("crawled_at", ["2026-11-29 10:00:00+00:00", "2026-11-29T10:00:00", "2026-11-29"])
def test_a_crawl_time_that_is_not_rfc3339_with_an_offset_gets_a_400_not_a_500(
	client: TestClient, aws: FakeAws, path: str, crawled_at: str
) -> None:
	record = _medicine() if path == PATH else {}
	response = client.post(path, headers=AUTH, json={"crawled_at": crawled_at, "records": [record]})
	assert response.status_code == 400
	assert response.headers["content-type"].startswith("application/problem+json")
	assert _entries(aws) == []
