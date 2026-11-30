"""Pipeline seam on floci and Postgres 18: POST /ingest -> EventBridge -> SQS -> normalizer -> provider.upserted."""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from proxyloom_contracts.events import MedicineUpsertedEvent, ProviderUpsertedEvent
from proxyloom_ingest import main as ingest_main
from proxyloom_ingest.settings import Settings as IngestSettings
from proxyloom_normalizer import handler
from proxyloom_normalizer.settings import Settings

from ..support import MEDICINE_NATURAL_KEY, NATURAL_KEY, medicine_dict, record_dict
from .conftest import MAX_RECEIVE_COUNT, Pipeline, query, receive

pytestmark = pytest.mark.integration

TOKEN = "secret-token"
TRACE_ID = "0af7651916cd43dd8448eb211c80319c"


@pytest.fixture
def ingest(pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch) -> TestClient:
	ingest_settings = IngestSettings(
		aws_endpoint_url=pipeline.endpoint,
		s3_bucket=pipeline.bucket,
		event_bus_name=pipeline.bus,
		ingest_token=TOKEN,
		rate_limit_per_minute=1000,
	)
	monkeypatch.setattr(ingest_main, "settings", ingest_settings)
	ingest_main._rate_buckets.clear()
	return TestClient(ingest_main.app)


CRAWL_BASE = datetime(2026, 11, 29, 10, 0, tzinfo=UTC)


def _post(client: TestClient, name: str, traceparent: str | None = None, *, crawl_minute: int = 0) -> None:
	headers = {"x-ingest-token": TOKEN, **({"traceparent": traceparent} if traceparent else {})}
	body = {"crawled_at": (CRAWL_BASE + timedelta(minutes=crawl_minute)).isoformat(), "records": [record_dict(name)]}
	assert client.post("/ingest", headers=headers, json=body).status_code == 202


def _consume(pipeline: Pipeline, settings: Settings) -> dict[str, Any]:
	"""One Lambda event-source-mapping step: receive, invoke the handler, delete what succeeded."""
	sqs = pipeline.client("sqs")
	message = receive(pipeline, pipeline.ingest_queue, visibility=1)
	assert message is not None, "no message reached the ingest queue"
	event = {"Records": [{"messageId": message["MessageId"], "body": message["Body"]}]}
	result = handler.process_event(settings, event, pipeline.client("events"))
	if not result["batchItemFailures"]:
		sqs.delete_message(QueueUrl=pipeline.ingest_queue, ReceiptHandle=message["ReceiptHandle"])
	return result


def _drain_upserted(pipeline: Pipeline, expected: int) -> list[ProviderUpsertedEvent]:
	sqs = pipeline.client("sqs")
	found: list[ProviderUpsertedEvent] = []
	deadline = time.monotonic() + 20
	while len(found) < expected and time.monotonic() < deadline:
		for message in sqs.receive_message(
			QueueUrl=pipeline.upserted_queue, MaxNumberOfMessages=10, WaitTimeSeconds=2
		).get("Messages", []):
			found.append(ProviderUpsertedEvent.model_validate(json.loads(message["Body"])["detail"]))
			sqs.delete_message(QueueUrl=pipeline.upserted_queue, ReceiptHandle=message["ReceiptHandle"])
	return found


def test_pipeline_from_ingest_to_upserted_event(
	pipeline: Pipeline, ingest: TestClient, settings: Settings, db: Any
) -> None:
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	_post(ingest, "Nemocnice v1", traceparent=f"00-{TRACE_ID}-b7ad6b7169203331-01")
	assert _consume(pipeline, settings)["batchItemFailures"] == []

	[first] = _drain_upserted(pipeline, 1)
	assert first.data.natural_key == NATURAL_KEY
	assert first.data.version == 1
	assert first.data.provider.name == "Nemocnice v1"
	assert first.traceparent is not None
	assert first.traceparent.split("-")[1] == TRACE_ID
	assert query(db, "SELECT current_version, provider_json->>'name' FROM providers") == [(1, "Nemocnice v1")]

	# The same record again: unchanged hash, no new version, no new event.
	_post(ingest, "Nemocnice v1", crawl_minute=1)
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	assert _drain_upserted(pipeline, 1) == []
	assert query(db, "SELECT count(*) FROM provider_versions") == [(1,)]

	# A changed record: version 2 with history kept.
	_post(ingest, "Nemocnice v2", crawl_minute=2)
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	[second] = _drain_upserted(pipeline, 1)
	assert second.data.version == 2
	assert query(db, "SELECT version, provider_json->>'name' FROM provider_versions ORDER BY version") == [
		(1, "Nemocnice v1"),
		(2, "Nemocnice v2"),
	]
	# The raw payload landed in S3 under its content address.
	keys = [o["Key"] for o in pipeline.client("s3").list_objects_v2(Bucket=pipeline.bucket)["Contents"]]
	assert len(keys) == 3  # three posts, three distinct bodies
	assert all(key.startswith("raw/") for key in keys)


def test_a_poison_message_lands_in_the_dlq_after_three_receives(pipeline: Pipeline, settings: Settings) -> None:
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	sqs = pipeline.client("sqs")
	sqs.send_message(QueueUrl=pipeline.ingest_queue, MessageBody="{poison")
	for _ in range(MAX_RECEIVE_COUNT):
		assert _consume(pipeline, settings)["batchItemFailures"] != []
		time.sleep(1.2)  # the queue's visibility timeout is 1 s
	# The fourth receive finds the message over maxReceiveCount and moves it to the DLQ.
	assert receive(pipeline, pipeline.ingest_queue, seconds=4, visibility=1) is None
	dead = receive(pipeline, pipeline.dlq, seconds=30)
	assert dead is not None
	assert dead["Body"] == "{poison"


def test_a_fresher_crawl_wins_whatever_order_the_batches_arrive_in(
	pipeline: Pipeline, ingest: TestClient, settings: Settings, db: Any
) -> None:
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	_post(ingest, "Fresh crawl", crawl_minute=10)
	_post(ingest, "Stale crawl", crawl_minute=5)
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	assert query(db, "SELECT current_version, provider_json->>'name' FROM providers") == [(1, "Fresh crawl")]
	assert [e.data.provider.name for e in _drain_upserted(pipeline, 1)] == ["Fresh crawl"]


def _post_medicine(client: TestClient, name: str, *, crawl_minute: int = 0) -> None:
	body = {"crawled_at": (CRAWL_BASE + timedelta(minutes=crawl_minute)).isoformat(), "records": [medicine_dict(name)]}
	assert client.post("/ingest/medicines", headers={"x-ingest-token": TOKEN}, json=body).status_code == 202


def _drain_upserted_messages(pipeline: Pipeline, expected: int) -> list[dict[str, Any]]:
	sqs = pipeline.client("sqs")
	found: list[dict[str, Any]] = []
	deadline = time.monotonic() + 20
	while len(found) < expected and time.monotonic() < deadline:
		for message in sqs.receive_message(
			QueueUrl=pipeline.upserted_queue, MaxNumberOfMessages=10, WaitTimeSeconds=2
		).get("Messages", []):
			found.append(json.loads(message["Body"]))
			sqs.delete_message(QueueUrl=pipeline.upserted_queue, ReceiptHandle=message["ReceiptHandle"])
	return found


def test_ema_pipeline_from_ingest_to_medicine_upserted_event(
	pipeline: Pipeline, ingest: TestClient, settings: Settings, db: Any
) -> None:
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	_post_medicine(ingest, "Ozempic v1")
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	[first] = _drain_upserted_messages(pipeline, 1)
	assert first["detail-type"] == "cz.espoem.proxyloom.medicine.upserted.v1"
	event = MedicineUpsertedEvent.model_validate(first["detail"])
	assert (event.data.natural_key, event.data.version) == (MEDICINE_NATURAL_KEY, 1)
	assert event.data.medicine.acknowledgement.credited_to == "European Medicines Agency"
	assert query(db, "SELECT current_version, medicine_json->>'name' FROM medicines") == [(1, "Ozempic v1")]

	# The same record again: no new version and no new event. A change: version 2, history kept.
	_post_medicine(ingest, "Ozempic v1", crawl_minute=1)
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	assert _drain_upserted_messages(pipeline, 1) == []
	_post_medicine(ingest, "Ozempic v2", crawl_minute=2)
	assert _consume(pipeline, settings)["batchItemFailures"] == []
	[second] = _drain_upserted_messages(pipeline, 1)
	assert MedicineUpsertedEvent.model_validate(second["detail"]).data.version == 2
	assert query(db, "SELECT version, medicine_json->>'name' FROM medicine_versions ORDER BY version") == [
		(1, "Ozempic v1"),
		(2, "Ozempic v2"),
	]
	assert query(db, "SELECT count(*) FROM providers") == [(0,)]


def test_an_nrpzs_and_an_ema_record_share_the_pipeline_without_mixing(
	pipeline: Pipeline, ingest: TestClient, settings: Settings, db: Any
) -> None:
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	_post(ingest, "Nemocnice")
	_post_medicine(ingest, "Ozempic")
	for _ in range(2):
		assert _consume(pipeline, settings)["batchItemFailures"] == []
	messages = _drain_upserted_messages(pipeline, 2)
	assert sorted(message["detail-type"] for message in messages) == [
		"cz.espoem.proxyloom.medicine.upserted.v1",
		"cz.espoem.proxyloom.provider.upserted.v1",
	]
	assert query(db, "SELECT natural_key FROM providers") == [(NATURAL_KEY,)]
	assert query(db, "SELECT natural_key FROM medicines") == [(MEDICINE_NATURAL_KEY,)]
