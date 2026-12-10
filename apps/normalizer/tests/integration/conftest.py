"""Containers and per-test resources for the integration tests: Postgres 18 and floci under Testcontainers."""

from __future__ import annotations

import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import boto3  # type: ignore[import-untyped]
import pg8000  # type: ignore[import-untyped]
import pytest
from testcontainers.core.container import DockerContainer

from proxyloom_normalizer.migrate import apply_migrations
from proxyloom_normalizer.settings import Settings

FLOCI_IMAGE = "docker.io/floci/floci:2.5.0"
POSTGRES_IMAGE = "docker.io/library/postgres:18.7-alpine"


@dataclass(frozen=True)
class Postgres:
	host: str
	port: int


def _wait(probe: Any, what: str, seconds: float = 60.0) -> None:
	deadline = time.monotonic() + seconds
	while True:
		try:
			probe()
			return
		except Exception:
			if time.monotonic() > deadline:
				raise TimeoutError(f"{what} did not become ready") from None
			time.sleep(0.5)


@pytest.fixture(scope="session")
def postgres() -> Iterator[Postgres]:
	container = (
		DockerContainer(POSTGRES_IMAGE)
		.with_env("POSTGRES_USER", "proxyloom")
		.with_env("POSTGRES_PASSWORD", "proxyloom")
		.with_env("POSTGRES_DB", "postgres")
		.with_exposed_ports(5432)
	)
	container.start()
	try:
		pg = Postgres(container.get_container_host_ip(), int(container.get_exposed_port(5432)))
		_wait(lambda: _admin(pg).close(), "postgres")
		yield pg
	finally:
		container.stop()


def _admin(pg: Postgres) -> Any:
	return pg8000.connect(host=pg.host, port=pg.port, user="proxyloom", password="proxyloom", database="postgres")


def database_url(pg: Postgres, name: str) -> str:
	return f"postgresql://proxyloom:proxyloom@{pg.host}:{pg.port}/{name}"


@pytest.fixture
def empty_database(postgres: Postgres) -> Iterator[Settings]:
	"""A fresh, unmigrated database for one test."""
	name = f"t_{uuid.uuid4().hex[:12]}"
	admin = _admin(postgres)
	admin.autocommit = True
	with admin.cursor() as cur:
		cur.execute(f'CREATE DATABASE "{name}"')
	try:
		yield Settings(database_url=database_url(postgres, name))
	finally:
		with admin.cursor() as cur:
			cur.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
		admin.close()


@pytest.fixture
def settings(empty_database: Settings) -> Settings:
	"""Settings for a fresh database with the migrations applied."""
	from proxyloom_normalizer.db import connect

	conn = connect(empty_database)
	try:
		apply_migrations(conn)
	finally:
		conn.close()
	return empty_database


@pytest.fixture
def db(settings: Settings) -> Iterator[Any]:
	from proxyloom_normalizer.db import connect

	conn = connect(settings)
	try:
		yield conn
	finally:
		conn.close()


def query(conn: Any, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
	with conn.cursor() as cur:
		cur.execute(sql, params)
		rows = [tuple(row) for row in cur.fetchall()]
	conn.commit()
	return rows


@pytest.fixture(scope="session")
def floci_endpoint(monkeypatch_session: pytest.MonkeyPatch) -> Iterator[str]:
	monkeypatch_session.setenv("AWS_ACCESS_KEY_ID", "test")
	monkeypatch_session.setenv("AWS_SECRET_ACCESS_KEY", "test")
	monkeypatch_session.delenv("AWS_SESSION_TOKEN", raising=False)
	monkeypatch_session.delenv("AWS_PROFILE", raising=False)
	container = DockerContainer(FLOCI_IMAGE).with_exposed_ports(4566)
	container.start()
	try:
		endpoint = f"http://{container.get_container_host_ip()}:{container.get_exposed_port(4566)}"
		_wait(lambda: aws("sqs", endpoint).list_queues(), "floci")
		yield endpoint
	finally:
		container.stop()


@pytest.fixture(scope="session")
def monkeypatch_session() -> Iterator[pytest.MonkeyPatch]:
	patch = pytest.MonkeyPatch()
	yield patch
	patch.undo()


def aws(service: str, endpoint: str) -> Any:
	return boto3.client(service, region_name="eu-north-1", endpoint_url=endpoint)


@dataclass(frozen=True)
class Pipeline:
	"""Per-test AWS resources: bucket, event bus, and queues wired like scripts/bootstrap-ingest.sh."""

	endpoint: str
	bucket: str
	bus: str
	ingest_queue: str
	dlq: str
	upserted_queue: str
	accuracy_queue: str
	finished_queue: str

	def client(self, service: str) -> Any:
		return aws(service, self.endpoint)


MAX_RECEIVE_COUNT = 3


@pytest.fixture
def pipeline(floci_endpoint: str) -> Pipeline:
	suffix = uuid.uuid4().hex[:10]
	sqs = aws("sqs", floci_endpoint)
	events = aws("events", floci_endpoint)
	s3 = aws("s3", floci_endpoint)
	bucket, bus = f"raw-{suffix}", f"bus-{suffix}"
	s3.create_bucket(Bucket=bucket, CreateBucketConfiguration={"LocationConstraint": "eu-north-1"})
	events.create_event_bus(Name=bus)

	def queue(name: str, attributes: dict[str, str] | None = None) -> tuple[str, str]:
		url = sqs.create_queue(QueueName=f"{name}-{suffix}", Attributes=attributes or {})["QueueUrl"]
		arn = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
		return url, arn

	dlq_url, dlq_arn = queue("dlq")
	redrive = f'{{"deadLetterTargetArn":"{dlq_arn}","maxReceiveCount":"{MAX_RECEIVE_COUNT}"}}'
	ingest_url, ingest_arn = queue("ingest", {"RedrivePolicy": redrive, "VisibilityTimeout": "1"})
	upserted_url, upserted_arn = queue("upserted")
	accuracy_url, accuracy_arn = queue("accuracy")
	for source, arn in (
		("cz.espoem.proxyloom.ingest", ingest_arn),
		("cz.espoem.proxyloom.normalizer", upserted_arn),
		("cz.espoem.proxyloom.accuracy-eval", accuracy_arn),
	):
		events.put_rule(Name=f"{source}-{suffix}", EventBusName=bus, EventPattern=f'{{"source":["{source}"]}}')
		events.put_targets(Rule=f"{source}-{suffix}", EventBusName=bus, Targets=[{"Id": "1", "Arn": arn}])
	# The accuracy evaluation's trigger, wired as infra/cdk/lib/accuracy-evaluation.ts wires it: the crawl.finished
	# event, by source and detail-type, to a queue, as the bare CloudEvent (`$.detail`).
	finished_url, finished_arn = queue("finished")
	events.put_rule(
		Name=f"crawl-finished-{suffix}",
		EventBusName=bus,
		EventPattern='{"source":["cz.espoem.proxyloom.crawl"],"detail-type":["cz.espoem.proxyloom.crawl.finished.v1"]}',
	)
	events.put_targets(
		Rule=f"crawl-finished-{suffix}",
		EventBusName=bus,
		Targets=[{"Id": "1", "Arn": finished_arn, "InputPath": "$.detail"}],
	)
	return Pipeline(floci_endpoint, bucket, bus, ingest_url, dlq_url, upserted_url, accuracy_url, finished_url)


def receive(
	pipeline: Pipeline, queue_url: str, *, seconds: float = 20.0, visibility: int = 30
) -> dict[str, Any] | None:
	"""Poll a queue until a message arrives or the deadline passes; the message is left on the queue."""
	sqs = pipeline.client("sqs")
	deadline = time.monotonic() + seconds
	while time.monotonic() < deadline:
		messages = sqs.receive_message(
			QueueUrl=queue_url, MaxNumberOfMessages=1, WaitTimeSeconds=2, VisibilityTimeout=visibility
		).get("Messages", [])
		if messages:
			return dict(messages[0])
	return None
