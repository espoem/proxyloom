"""One trace from a crawl to provider.upserted (ticket 25), across Node and Python processes.

The real built Actor crawls the fixture site through the real rotator and a loopback proxy, posts its records to the
real ingest service (uvicorn on a loopback port, floci for S3 and EventBridge), the SQS worker loop normalizes them
into Postgres, and the emitted `provider.upserted` events are read from their queue. The Actor exports its spans over
OTLP/HTTP JSON to a receiver in this test, so the assertion compares the trace id of the Actor's root span with the
`traceparent` of every emitted event.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import pytest
import uvicorn
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from proxyloom_contracts.events import ProviderUpsertedEvent
from proxyloom_ingest import main as ingest_main
from proxyloom_ingest.settings import Settings as IngestSettings
from proxyloom_normalizer import handler, worker
from proxyloom_normalizer.settings import Settings

from .conftest import Pipeline

pytestmark = pytest.mark.integration

REPO = Path(__file__).resolve().parents[4]
ACTOR_DIR = REPO / "apps" / "actor"
TOKEN = "seam-token"
VALID_PROVIDERS = 5  # the NRPZS fixture holds five valid and two invalid detail pages


class InProcessSpans:
	"""The spans of the two Python services, read in memory; and the ingested events the worker was handed."""

	def __init__(self) -> None:
		self.ingest = InMemorySpanExporter()
		self.normalizer = InMemorySpanExporter()
		self.ingested: list[dict[str, Any]] = []


@pytest.fixture
def python_spans(monkeypatch: pytest.MonkeyPatch) -> InProcessSpans:
	seen = InProcessSpans()
	ingest_main.tracer_provider.add_span_processor(SimpleSpanProcessor(seen.ingest))
	handler.tracer_provider.add_span_processor(SimpleSpanProcessor(seen.normalizer))
	real = handler.process_event

	def spy(settings: Settings, event: dict[str, Any], events: Any, should_stop: Any = None) -> dict[str, Any]:
		for record in event["Records"]:
			seen.ingested.append(json.loads(record["body"])["detail"])
		return real(settings, event, events, should_stop)

	monkeypatch.setattr(handler, "process_event", spy)
	return seen


class OtlpReceiver:
	"""Collects the spans of OTLP/HTTP JSON trace exports."""

	def __init__(self) -> None:
		self.spans: list[dict[str, Any]] = []
		receiver = self

		class Handler(BaseHTTPRequestHandler):
			def do_POST(self) -> None:
				body = self._body()
				if self.path == "/v1/traces":
					payload = json.loads(body or b"{}")
					for resource in payload.get("resourceSpans", []):
						for scope in resource.get("scopeSpans", []):
							receiver.spans.extend(scope.get("spans", []))
				self.send_response(200)
				self.send_header("content-type", "application/json")
				self.end_headers()
				self.wfile.write(b"{}")

			def _body(self) -> bytes:
				"""The request body; Node sends the OTLP export chunked, without a Content-Length."""
				if self.headers.get("transfer-encoding", "").lower() != "chunked":
					return self.rfile.read(int(self.headers.get("content-length", "0")))
				chunks = []
				while size := int(self.rfile.readline().split(b";")[0], 16):
					chunks.append(self.rfile.read(size))
					self.rfile.readline()
				self.rfile.readline()
				return b"".join(chunks)

			def log_message(self, *_args: Any) -> None:
				return

		self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
		self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.005}, daemon=True)

	@property
	def url(self) -> str:
		return f"http://127.0.0.1:{self.server.server_address[1]}"

	def __enter__(self) -> OtlpReceiver:
		self.thread.start()
		return self

	def __exit__(self, *_exc: object) -> None:
		self.server.shutdown()
		self.server.server_close()


@contextmanager
def _node_process(args: list[str], env: dict[str, str], ready_prefix: str) -> Iterator[str]:
	"""Start a Node script and yield the URL it prints after `ready_prefix`; stop it with SIGTERM."""
	process = subprocess.Popen(
		[shutil.which("node") or "node", *args], env=env, stdout=subprocess.PIPE, text=True, cwd=ACTOR_DIR
	)
	try:
		assert process.stdout is not None
		line = process.stdout.readline()
		assert line.startswith(ready_prefix), f"unexpected first line: {line!r}"
		yield line.removeprefix(ready_prefix).strip()
	finally:
		process.terminate()
		process.wait(timeout=10)


@contextmanager
def _ingest_server(pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
	monkeypatch.setattr(
		ingest_main,
		"settings",
		IngestSettings(
			aws_endpoint_url=pipeline.endpoint,
			s3_bucket=pipeline.bucket,
			event_bus_name=pipeline.bus,
			ingest_token=TOKEN,
			rate_limit_per_minute=1000,
		),
	)
	ingest_main._rate_buckets.clear()
	server = uvicorn.Server(uvicorn.Config(ingest_main.app, host="127.0.0.1", port=0, log_level="warning"))
	thread = threading.Thread(target=server.run, daemon=True)
	thread.start()
	deadline = time.monotonic() + 15
	while not server.started and time.monotonic() < deadline:
		time.sleep(0.05)
	assert server.started, "ingest did not start"
	port = server.servers[0].sockets[0].getsockname()[1]
	try:
		yield f"http://127.0.0.1:{port}"
	finally:
		server.should_exit = True
		thread.join(timeout=10)


def _run_actor(ingest_url: str, otlp_url: str | None) -> dict[str, Any]:
	"""Crawl the fixture site with the built Actor; return its OUTPUT record."""
	base_env = {"PATH": os.environ.get("PATH", ""), "FIXTURE_HOST": "127.0.0.1", "FIXTURE_PORT": "0"}
	with TemporaryDirectory(prefix="actor-seam-") as storage:
		kv = Path(storage, "key_value_stores", "default")
		kv.mkdir(parents=True)
		with (
			_node_process(["fixtures/server.ts"], base_env, "fixture listening on ") as fixture,
			_node_process(["fixtures/upstream-proxy.ts"], base_env, "upstream listening on ") as upstream,
		):
			kv.joinpath("INPUT.json").write_text(
				json.dumps(
					{
						"startUrl": f"{fixture}/poskytovatele/",
						"hostRates": "127.0.0.1=5/s",
						"allowFastHostRates": True,
					}
				)
			)
			env = {
				**base_env,
				"APIFY_LOCAL_STORAGE_DIR": storage,
				"CRAWLEE_STORAGE_DIR": storage,
				"APIFY_DISABLE_OUTDATED_WARNING": "1",
				"ROTATOR_UPSTREAMS": upstream,
				"ROTATOR_ALLOW_PRIVATE_TARGETS": "true",
				"INGEST_URL": ingest_url,
				"INGEST_TOKEN": TOKEN,
				"OTEL_METRICS_EXPORTER": "none",
				"OTEL_BSP_SCHEDULE_DELAY": "200",
			}
			if otlp_url:
				env |= {"OTEL_EXPORTER_OTLP_ENDPOINT": otlp_url, "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json"}
			done = subprocess.run(
				[shutil.which("node") or "node", "dist/main.js"],
				env=env,
				cwd=ACTOR_DIR,
				capture_output=True,
				text=True,
				timeout=120,
			)
		assert done.returncode == 0, done.stdout[-2000:] + done.stderr[-2000:]
		output = dict(json.loads(kv.joinpath("OUTPUT").read_text()))
		if otlp_url:
			# The runbook tells a person to search Tempo for the trace id the run logged: it is in the log.
			assert "Trace started" in done.stdout + done.stderr
			assert output["traceId"] in done.stdout + done.stderr
		return output


def _normalize_everything(pipeline: Pipeline, settings: Settings, expected: int) -> list[ProviderUpsertedEvent]:
	"""Run the worker loop until `expected` provider.upserted events are on their queue; return them."""
	sqs = pipeline.client("sqs")
	events = pipeline.client("events")
	found: list[ProviderUpsertedEvent] = []
	deadline = time.monotonic() + 60
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	while len(found) < expected and time.monotonic() < deadline:
		worker.poll_once(settings, pipeline.ingest_queue, sqs, events, 1)
		for message in sqs.receive_message(
			QueueUrl=pipeline.upserted_queue, MaxNumberOfMessages=10, WaitTimeSeconds=1
		).get("Messages", []):
			found.append(ProviderUpsertedEvent.model_validate(json.loads(message["Body"])["detail"]))
			sqs.delete_message(QueueUrl=pipeline.upserted_queue, ReceiptHandle=message["ReceiptHandle"])
	return found


def test_every_upserted_event_carries_the_trace_id_of_the_actors_root_span(
	pipeline: Pipeline, settings: Settings, monkeypatch: pytest.MonkeyPatch, python_spans: InProcessSpans
) -> None:
	with OtlpReceiver() as otlp, _ingest_server(pipeline, monkeypatch) as ingest_url:
		output = _run_actor(ingest_url, otlp.url)
		upserted = _normalize_everything(pipeline, settings, VALID_PROVIDERS)
		spans = list(otlp.spans)

	assert len(upserted) == VALID_PROVIDERS
	[root] = [span for span in spans if span["name"] == "crawl run"]
	assert not root.get("parentSpanId")
	trace_id = root["traceId"]
	assert output["traceId"] == trace_id
	assert {event.traceparent.split("-")[1] for event in upserted if event.traceparent} == {trace_id}
	assert all(event.traceparent for event in upserted)
	# The hop is visible as a client span that is a child of the root, and the emitted span ids are not the root's.
	batches = [span for span in spans if span["name"] == "ingest batch"]
	assert batches
	assert {span["traceId"] for span in batches} == {trace_id}
	assert {span["parentSpanId"] for span in batches} == {root["spanId"]}
	assert all(event.traceparent.split("-")[2] != root["spanId"] for event in upserted if event.traceparent)

	# Hop by hop. ingest: its server spans are children of the Actor's `ingest batch` spans.
	ingest_spans = {format(span.context.span_id, "016x"): span for span in python_spans.ingest.get_finished_spans()}
	servers = [span for span in ingest_spans.values() if span.kind.name == "SERVER"]
	assert servers
	for server in servers:
		assert server.parent is not None
		assert format(server.context.trace_id, "032x") == trace_id
		assert format(server.parent.span_id, "016x") in {span["spanId"] for span in batches}
	# provider.record.ingested: the traceparent is the ingest server span of the same trace.
	assert len(python_spans.ingested) >= VALID_PROVIDERS
	server_ids = {format(span.context.span_id, "016x") for span in servers}
	for ingested in python_spans.ingested:
		version, ingested_trace, ingested_span, _flags = ingested["traceparent"].split("-")
		assert (version, ingested_trace) == ("00", trace_id)
		assert ingested_span in server_ids
	# normalizer: each consumer span is a CONSUMER child of an ingest server span, and provider.upserted carries it.
	consumers = [span for span in python_spans.normalizer.get_finished_spans() if span.name == "normalize record"]
	assert len(consumers) == len(python_spans.ingested)
	for consumer in consumers:
		assert consumer.kind.name == "CONSUMER"
		assert consumer.parent is not None
		assert format(consumer.context.trace_id, "032x") == trace_id
		assert format(consumer.parent.span_id, "016x") in server_ids
	consumer_ids = {format(span.context.span_id, "016x") for span in consumers}
	assert {event.traceparent.split("-")[2] for event in upserted if event.traceparent} <= consumer_ids


def test_without_an_otlp_endpoint_the_pipeline_still_runs_and_ingest_starts_a_fresh_trace(
	pipeline: Pipeline, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
	with OtlpReceiver() as otlp, _ingest_server(pipeline, monkeypatch) as ingest_url:
		output = _run_actor(ingest_url, None)
		upserted = _normalize_everything(pipeline, settings, VALID_PROVIDERS)
		spans = list(otlp.spans)

	assert spans == []
	assert "traceId" not in output
	assert len(upserted) == VALID_PROVIDERS
	# Ingest began a trace per request, so the events still carry a valid traceparent, and it is not an Actor trace.
	assert all(event.traceparent for event in upserted)
