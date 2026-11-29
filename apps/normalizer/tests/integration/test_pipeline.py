"""Pipeline seam: POST /ingest -> emitted provider.upserted."""

from __future__ import annotations

import contextlib
import json
import os
import time
import uuid
from collections.abc import Iterator
from typing import Any

import boto3  # type: ignore[import-untyped]
import pytest
from testcontainers.core.container import DockerContainer

pytestmark = pytest.mark.integration

FLOCI_IMAGE = "docker.io/floci/floci:2.5.0"
POSTGRES_IMAGE = "docker.io/library/postgres:18.7-alpine"


def _aws(endpoint: str) -> dict[str, Any]:
	return {
		"aws_access_key_id": "test",
		"aws_secret_access_key": "test",
		"region_name": "eu-north-1",
		"endpoint_url": endpoint,
	}


@pytest.fixture(scope="module")
def stack() -> Iterator[dict[str, Any]]:
	# Postgres
	pg = (
		DockerContainer(POSTGRES_IMAGE)
		.with_env("POSTGRES_USER", "proxyloom")
		.with_env("POSTGRES_PASSWORD", "proxyloom")
		.with_env("POSTGRES_DB", "proxyloom")
		.with_exposed_ports(5432)
	)
	pg.start()
	pg_host = pg.get_container_host_ip()
	pg_port = int(pg.get_exposed_port(5432))

	# Floci
	floci = DockerContainer(FLOCI_IMAGE).with_exposed_ports(4566)
	floci.start()
	endpoint = f"http://{floci.get_container_host_ip()}:{floci.get_exposed_port(4566)}"
	# wait for floci readiness
	time.sleep(5)

	yield {
		"pg_host": pg_host,
		"pg_port": pg_port,
		"endpoint": endpoint,
	}

	pg.stop()
	floci.stop()


def _create_bucket(endpoint: str) -> None:
	s3 = boto3.client("s3", **_aws(endpoint))
	with contextlib.suppress(Exception):
		s3.create_bucket(Bucket="proxyloom-raw", CreateBucketConfiguration={"LocationConstraint": "eu-north-1"})


def _create_ssm_token(endpoint: str) -> None:
	ssm = boto3.client("ssm", **_aws(endpoint))
	with contextlib.suppress(Exception):
		ssm.put_parameter(Name="/proxyloom/ingest-token", Value="secret-token", Type="SecureString", Overwrite=True)


def _create_queues(endpoint: str) -> tuple[str, str]:
	sqs = boto3.client("sqs", **_aws(endpoint))
	ingest_q = sqs.create_queue(QueueName="ingest-events")["QueueUrl"]
	upserted_q = sqs.create_queue(QueueName="upserted-events")["QueueUrl"]
	return ingest_q, upserted_q


def _account_id() -> str:
	return "000000000000"


def _setup_eventbridge(endpoint: str, ingest_q: str, upserted_q: str) -> None:
	events = boto3.client("events", **_aws(endpoint))
	sqs = boto3.client("sqs", **_aws(endpoint))
	ingest_arn = sqs.get_queue_attributes(QueueUrl=ingest_q, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
	upserted_arn = sqs.get_queue_attributes(QueueUrl=upserted_q, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]

	# Allow EventBridge to send to queues
	for q_url, q_arn in ((ingest_q, ingest_arn), (upserted_q, upserted_arn)):
		policy = {
			"Version": "2012-10-17",
			"Statement": [
				{
					"Sid": "allow-events",
					"Effect": "Allow",
					"Principal": {"Service": "events.amazonaws.com"},
					"Action": "sqs:SendMessage",
					"Resource": q_arn,
				}
			],
		}
		sqs.set_queue_attributes(QueueUrl=q_url, Attributes={"Policy": json.dumps(policy)})

	events.put_rule(
		Name="ingest-to-sqs",
		EventBusName="default",
		EventPattern=json.dumps({"source": ["cz.espoem.proxyloom.ingest"]}),
	)
	events.put_targets(Rule="ingest-to-sqs", EventBusName="default", Targets=[{"Id": "1", "Arn": ingest_arn}])

	events.put_rule(
		Name="upserted-to-sqs",
		EventBusName="default",
		EventPattern=json.dumps({"source": ["cz.espoem.proxyloom.normalizer"]}),
	)
	events.put_targets(Rule="upserted-to-sqs", EventBusName="default", Targets=[{"Id": "1", "Arn": upserted_arn}])


def test_pipeline(stack: dict[str, Any]) -> None:
	endpoint = stack["endpoint"]
	pg_host = stack["pg_host"]
	pg_port = stack["pg_port"]

	_create_bucket(endpoint)
	_create_ssm_token(endpoint)
	ingest_q, upserted_q = _create_queues(endpoint)
	_setup_eventbridge(endpoint, ingest_q, upserted_q)

	# Configure ingest settings
	os.environ["AWS_ENDPOINT_URL"] = endpoint
	os.environ["AWS_REGION"] = "eu-north-1"
	os.environ["AWS_ACCESS_KEY_ID"] = "test"
	os.environ["AWS_SECRET_ACCESS_KEY"] = "test"
	os.environ["S3_BUCKET"] = "proxyloom-raw"
	os.environ["EVENT_BUS_NAME"] = "default"
	os.environ["SSM_PARAMETER_NAME"] = "/proxyloom/ingest-token"
	os.environ["INGEST_TOKEN"] = "secret-token"

	from proxyloom_ingest import main as ingest_main
	from proxyloom_ingest.settings import Settings

	settings = Settings(
		aws_endpoint_url=endpoint,
		aws_region="eu-north-1",
		s3_bucket="proxyloom-raw",
		event_bus_name="default",
		ssm_parameter_name="/proxyloom/ingest-token",
		ingest_token="secret-token",
	)
	ingest_main.settings = settings
	ingest_main.fetch_ingest_token = lambda _s: "secret-token"  # type: ignore[assignment,attr-defined]

	from fastapi.testclient import TestClient

	client = TestClient(ingest_main.app)
	record = {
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
	resp = client.post("/ingest", headers={"x-ingest-token": "secret-token"}, json=[record])
	assert resp.status_code == 202

	# Poll ingest queue
	sqs = boto3.client("sqs", **_aws(endpoint))
	ingest_msg = None
	for _ in range(30):
		out = sqs.receive_message(QueueUrl=ingest_q, MaxNumberOfMessages=1, WaitTimeSeconds=2)
		msgs = out.get("Messages", [])
		if msgs:
			ingest_msg = msgs[0]
			break
	assert ingest_msg is not None
	body = json.loads(ingest_msg["Body"])
	detail = body.get("detail", body)

	# Invoke normalizer
	os.environ["PG_HOST"] = pg_host
	os.environ["PG_PORT"] = str(pg_port)
	os.environ["PG_USER"] = "proxyloom"
	os.environ["PG_PASSWORD"] = "proxyloom"
	os.environ["PG_DATABASE"] = "proxyloom"
	os.environ["AWS_ENDPOINT_URL"] = endpoint
	os.environ["EVENT_BUS_NAME"] = "default"

	from proxyloom_normalizer import handler as norm_handler
	from proxyloom_normalizer.settings import get_settings

	get_settings.cache_clear() if hasattr(get_settings, "cache_clear") else None
	# settings is lru_cached; recreate by monkey? We'll call get_settings after env set; cache may be stale.
	# Clear cache manually:

	# lru_cache clear
	get_settings.cache_clear()

	event = {
		"Records": [
			{"messageId": str(uuid.uuid4()), "body": json.dumps(body if "detail" in body else {"detail": detail})}
		]
	}
	# Simpler: pass original ingest_msg body
	event = {"Records": [{"messageId": str(uuid.uuid4()), "body": ingest_msg["Body"]}]}
	result = norm_handler.handler(event, None)
	assert result["batchItemFailures"] == []

	# Poll upserted queue
	upserted_msg = None
	for _ in range(30):
		out = sqs.receive_message(QueueUrl=upserted_q, MaxNumberOfMessages=1, WaitTimeSeconds=2)
		msgs = out.get("Messages", [])
		if msgs:
			upserted_msg = msgs[0]
			break
	assert upserted_msg is not None
	up_body = json.loads(upserted_msg["Body"])
	up_detail = up_body.get("detail", up_body)
	from proxyloom_contracts.events import ProviderUpsertedEvent

	ProviderUpsertedEvent.model_validate(up_detail)

	# Check DB
	import pg8000  # type: ignore[import-untyped]

	conn = pg8000.connect(host=pg_host, port=pg_port, user="proxyloom", password="proxyloom", database="proxyloom")
	with conn.cursor() as cur:
		cur.execute("SELECT current_content_hash FROM providers WHERE natural_key = %s", ("nrpzs:27082512:P1",))
		row = cur.fetchone()
	assert row is not None
