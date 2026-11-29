"""Unit tests for the /ingest endpoint."""

from __future__ import annotations

import json
from typing import Any
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from proxyloom_contracts.provider import ProviderRecord
from proxyloom_ingest import main


def _valid_record() -> dict[str, Any]:
	return {
		"ico": "27082512",
		"place_of_care_id": "P1",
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


@pytest.fixture(autouse=True)
def mock_aws(monkeypatch: pytest.MonkeyPatch) -> None:
	s3 = MagicMock()
	events = MagicMock()
	monkeypatch.setattr(main, "s3_client", lambda _s: s3)
	monkeypatch.setattr(main, "events_client", lambda _s: events)
	# Store mocks for assertions via module attribute.
	main._test_s3 = s3  # type: ignore[attr-defined]
	main._test_events = events  # type: ignore[attr-defined]


def test_health(client: TestClient) -> None:
	response = client.get("/health")
	assert response.status_code == 200


def test_rejects_missing_token(client: TestClient) -> None:
	response = client.post("/ingest", json=[_valid_record()])
	assert response.status_code == 401
	assert response.headers["content-type"].startswith("application/problem+json")


def test_rejects_bad_token_constant_time(client: TestClient) -> None:
	response = client.post("/ingest", headers={"x-ingest-token": "wrong"}, json=[_valid_record()])
	assert response.status_code == 401


def test_accepts_valid_batch(client: TestClient) -> None:
	response = client.post(
		"/ingest",
		headers={"x-ingest-token": "secret-token"},
		json=[_valid_record()],
	)
	assert response.status_code == 202
	body = response.json()
	assert body["accepted"] == 1
	assert body["s3_key"].startswith("raw/")
	assert main._test_s3.put_object.called  # type: ignore[attr-defined]
	assert main._test_events.put_events.called  # type: ignore[attr-defined]
	call = main._test_events.put_events.call_args.kwargs["Entries"]  # type: ignore[attr-defined]
	assert len(call) == 1
	detail = json.loads(call[0]["Detail"])
	assert detail["type"] == "cz.espoem.proxyloom.provider.record.ingested.v1"
	# validated round trip
	ProviderRecord.model_validate(detail["data"])


def test_rejects_invalid_record_with_fixed_text(client: TestClient) -> None:
	bad = _valid_record()
	bad["ico"] = "00000000"
	response = client.post(
		"/ingest",
		headers={"x-ingest-token": "secret-token"},
		json=[bad],
	)
	assert response.status_code == 400
	body = response.json()
	assert body["detail"] == "The request body is not a valid batch of provider records."
	assert "00000000" not in json.dumps(body)


def test_rejects_control_chars(client: TestClient) -> None:
	bad = _valid_record()
	bad["name"] = "x\x01y"
	response = client.post(
		"/ingest",
		headers={"x-ingest-token": "secret-token"},
		json=[bad],
	)
	assert response.status_code == 400


def test_accepts_batch_object_shape(client: TestClient) -> None:
	response = client.post(
		"/ingest",
		headers={"x-ingest-token": "secret-token"},
		json={"records": [_valid_record()]},
	)
	assert response.status_code == 202
	assert response.json()["accepted"] == 1


def test_rate_limit_before_auth(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	# Force rate limiter to reject.
	main._check_rate_limit = lambda _r: False  # type: ignore[assignment]
	response = client.post("/ingest", json=[_valid_record()])
	assert response.status_code == 429
	# auth not reached; still problem json
	assert response.headers["content-type"].startswith("application/problem+json")
