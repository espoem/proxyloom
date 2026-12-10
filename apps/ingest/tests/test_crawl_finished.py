"""POST /ingest/finished: the Actor's end-of-crawl notice becomes crawl.finished.v1 on the bus (ADR 0013)."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from proxyloom_contracts import CrawlFinishedEvent
from proxyloom_ingest import main
from proxyloom_runtime.contracts import contracts_version

from .conftest import FakeAws
from .test_ingest import AUTH, CRAWLED_AT, _batch, _valid_record
from .test_ingest_medicines import _medicine

PATH = "/ingest/finished"
DETAIL = "The request body is not a valid end-of-crawl notice."
NOTICE: dict[str, Any] = {
	"crawl_id": "0b9c1f1e-5d62-4a62-9a3b-6a0f8f3f5d11",
	"crawled_at": CRAWLED_AT,
	"finished_at": "2026-11-29T10:05:00+00:00",
	"providers_sent": 20,
	"medicines_sent": 1,
}


def _entries(aws: FakeAws) -> list[dict[str, Any]]:
	return [entry for call in aws.events.put_events.call_args_list for entry in call.kwargs["Entries"]]


def test_a_notice_becomes_one_validated_event_on_the_bus(client: TestClient, aws: FakeAws) -> None:
	response = client.post(PATH, headers=AUTH, json=NOTICE)
	assert response.status_code == 202
	assert response.json() == {"crawl_id": NOTICE["crawl_id"]}
	[entry] = _entries(aws)
	assert entry["DetailType"] == "cz.espoem.proxyloom.crawl.finished.v1"
	assert entry["Source"] == "cz.espoem.proxyloom.crawl"
	event = CrawlFinishedEvent.model_validate(json.loads(entry["Detail"]))
	assert event.id == f"crawl:{NOTICE['crawl_id']}"
	assert event.data.providers_sent == 20
	assert f"/contracts-v{contracts_version()}/" in str(event.dataschema)


def test_the_record_events_pin_their_dataschema_to_the_contracts_tag(client: TestClient, aws: FakeAws) -> None:
	client.post("/ingest", headers=AUTH, json=_batch([_valid_record()]))
	client.post("/ingest/medicines", headers=AUTH, json=_batch([_medicine()]))
	schemas = {json.loads(entry["Detail"])["dataschema"] for entry in _entries(aws)}
	version = contracts_version()
	assert schemas == {
		f"https://raw.githubusercontent.com/espoem/proxyloom/contracts-v{version}/packages/contracts/schema/{name}.v1.json"
		for name in ("provider.record", "medicine.record")
	}


def test_a_notice_without_a_token_or_with_a_bad_one_is_refused(client: TestClient, aws: FakeAws) -> None:
	assert client.post(PATH, json=NOTICE).status_code == 401
	assert client.post(PATH, headers={"x-ingest-token": "wrong"}, json=NOTICE).status_code == 401
	aws.events.put_events.assert_not_called()


@pytest.mark.parametrize(
	"overrides",
	[
		{"crawl_id": "run-1\n"},
		{"crawl_id": "   "},
		{"crawl_id": "run\x01"},
		{"crawl_id": "HG7ml7Z0aEXAMPLE"},
		{"crawl_id": "a" * 64},
		{"crawl_id": ""},
		{"providers_sent": -1},
		{"providers_sent": "20"},
		{"medicines_sent": True},
		{"finished_at": "2026-11-29T09:00:00+00:00"},
		{"finished_at": "2026-11-29 10:05:00+00:00"},
		{"finished_at": "2026-11-29T10:05:00"},
		{"finished_at": (datetime.now(UTC) + timedelta(days=1)).isoformat()},
		{"records": []},
	],
)
def test_a_hostile_notice_gets_the_fixed_problem_and_emits_nothing(
	client: TestClient, aws: FakeAws, overrides: dict[str, Any]
) -> None:
	response = client.post(PATH, headers=AUTH, json={**NOTICE, **overrides})
	assert response.status_code == 400
	assert response.headers["content-type"].startswith("application/problem+json")
	assert response.json()["detail"] == DETAIL
	aws.events.put_events.assert_not_called()


@pytest.mark.parametrize("body", [b"", b"[]", b"null", b"{", b'{"crawl_id": "x"}', b"\xff\xfe"])
def test_a_malformed_body_gets_the_fixed_problem(client: TestClient, aws: FakeAws, body: bytes) -> None:
	response = client.post(PATH, headers={**AUTH, "content-type": "application/json"}, content=body)
	assert response.status_code == 400
	assert response.json()["detail"] == DETAIL


def test_an_oversized_notice_is_refused_before_parsing(client: TestClient, aws: FakeAws) -> None:
	response = client.post(PATH, headers=AUTH, content=b"{" + b" " * (main.settings.max_body_bytes + 1))
	assert response.status_code == 413
	aws.events.put_events.assert_not_called()


def test_a_failed_put_is_a_fixed_500_and_never_echoes_the_error(client: TestClient, aws: FakeAws) -> None:
	aws.events.put_events.side_effect = RuntimeError("secret-host.internal refused")
	response = client.post(PATH, headers=AUTH, json=NOTICE)
	assert response.status_code == 500
	assert "secret-host" not in response.text


def test_the_notice_route_is_rate_limited_before_auth(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setattr(main.settings, "rate_limit_per_minute", 1)
	assert client.post(PATH, json=NOTICE).status_code == 401
	assert client.post(PATH, json=NOTICE).status_code == 429
