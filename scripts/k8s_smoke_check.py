"""Checks the pipeline from inside the cluster.

Run: `kubectl exec -i deploy/normalizer -- python - <mode> < scripts/k8s_smoke_check.py`, with mode `pipeline` (the
provider.upserted events, the dead-letter queue and the database rows after a crawl) or `resources` (the AWS resources
the bootstrap created are present: bucket, queues, rules and their targets).

It runs in the normalizer pod because that pod may reach floci and PostgreSQL under the default-deny policies, and its
image already holds boto3, the contracts and the database helper. It reads the queue that stands in for teleward's
provider.upserted consumer and the normalizer's own database, and exits non-zero with a reason on any mismatch.
"""

import json
import os
import sys
import time

import boto3

from proxyloom_contracts.events import ProviderUpsertedEvent
from proxyloom_normalizer.db import connect
from proxyloom_normalizer.settings import get_settings

EXPECTED = int(os.environ.get("SMOKE_EXPECTED_PROVIDERS", "5"))
ENDPOINT = os.environ["AWS_ENDPOINT_URL"]
BASE = ENDPOINT.rstrip("/") + "/000000000000/"
UPSERTED_QUEUE = BASE + os.environ.get("SMOKE_UPSERTED_QUEUE", "proxyloom-upserted")
DLQ = BASE + os.environ.get("SMOKE_DLQ", "proxyloom-ingest-events-dlq")

REGION = os.environ["AWS_REGION"]
sqs = boto3.client("sqs", endpoint_url=ENDPOINT, region_name=REGION)


def fail(reason: str) -> None:
	print(f"FAIL: {reason}", file=sys.stderr)
	sys.exit(1)


def check_pipeline() -> None:
	events: dict[str, ProviderUpsertedEvent] = {}
	deadline = time.monotonic() + 90
	while len(events) < EXPECTED and time.monotonic() < deadline:
		for message in sqs.receive_message(QueueUrl=UPSERTED_QUEUE, MaxNumberOfMessages=10, WaitTimeSeconds=2).get(
			"Messages", []
		):
			event = ProviderUpsertedEvent.model_validate(json.loads(message["Body"])["detail"])
			events[event.data.natural_key] = event
			sqs.delete_message(QueueUrl=UPSERTED_QUEUE, ReceiptHandle=message["ReceiptHandle"])
	if len(events) != EXPECTED:
		fail(f"expected {EXPECTED} provider.upserted events, got {len(events)}")
	missing = [key for key, event in events.items() if not event.traceparent]
	if missing:
		fail(f"provider.upserted without a traceparent: {missing}")
	print(f"ok: {len(events)} provider.upserted events, each with a valid traceparent")

	dead = int(
		sqs.get_queue_attributes(QueueUrl=DLQ, AttributeNames=["ApproximateNumberOfMessages"])["Attributes"][
			"ApproximateNumberOfMessages"
		]
	)
	if dead:
		fail(f"{dead} messages reached the dead-letter queue")
	print("ok: the dead-letter queue is empty")

	conn = connect(get_settings())
	try:
		with conn.cursor() as cur:
			cur.execute("SELECT count(*) FROM providers")
			rows = cur.fetchone()[0]
	finally:
		conn.close()
	if rows != EXPECTED:
		fail(f"expected {EXPECTED} rows in providers, got {rows}")
	print(f"ok: {rows} rows in providers")


def check_resources() -> None:
	"""What the one-time bootstrap created must still be there after a floci pod replacement."""
	names = {url.rsplit("/", 1)[-1] for url in sqs.list_queues().get("QueueUrls", [])}
	expected_queues = {"proxyloom-ingest-events", "proxyloom-ingest-events-dlq", "proxyloom-upserted"}
	if not expected_queues <= names:
		fail(f"queues missing: {sorted(expected_queues - names)}")
	s3 = boto3.client("s3", endpoint_url=ENDPOINT, region_name=REGION)
	if not s3.list_buckets().get("Buckets"):
		fail("the raw bucket is missing")
	events = boto3.client("events", endpoint_url=ENDPOINT, region_name=REGION)
	for rule in ("proxyloom-ingest-to-sqs", "proxyloom-upserted-to-sqs"):
		if not events.list_targets_by_rule(Rule=rule).get("Targets"):
			fail(f"rule {rule} or its target is missing")
	print("ok: the bucket, the three queues and both rules with their targets are present")


MODES = {"pipeline": check_pipeline, "resources": check_resources}
mode = sys.argv[1] if len(sys.argv) > 1 else "pipeline"
if mode not in MODES:
	fail(f"unknown mode {mode!r}; use one of {sorted(MODES)}")
MODES[mode]()
