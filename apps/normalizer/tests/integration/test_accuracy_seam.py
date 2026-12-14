"""Pipeline seam: fixture crawl records → ingest → EventBridge → SQS → normalizer → accuracy-eval.

The crawl-through-rotator leg is covered by `apps/actor/src/main.integration.spec.ts` (tinyproxy → fixture site).
This test starts where that one ends: it posts the crawled records with their crawl timestamps, checks the
normalized database the normalizer produced, and asserts the known-answer accuracy event against recorded excerpts
of the two official ground-truth file formats served over loopback HTTP.
"""

from __future__ import annotations

import hashlib
import io
import json
import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import Any, Literal, cast
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
from pydantic import AnyUrl

from proxyloom_accuracy_eval import fields as eval_fields
from proxyloom_accuracy_eval import handler as eval_handler
from proxyloom_accuracy_eval import metrics as eval_metrics
from proxyloom_accuracy_eval.events import build_evaluated_event, event_detail, ground_truth_file
from proxyloom_accuracy_eval.ground_truth import (
	CSV_CONTENT_TYPE,
	XLSX_CONTENT_TYPE,
	DownloadedFile,
	download,
)
from proxyloom_accuracy_eval.settings import Settings as EvalSettings
from proxyloom_contracts.accuracy import ACCURACY_EVALUATED_V1_TYPE, AccuracyEvaluatedEvent
from proxyloom_contracts.crawl import CrawlFinishedEvent
from proxyloom_ingest import main as ingest_main
from proxyloom_ingest.settings import Settings as IngestSettings
from proxyloom_normalizer.settings import Settings

from .conftest import Pipeline, query, receive
from .test_pipeline import _consume

pytestmark = pytest.mark.integration

TOKEN = "secret-token"
RUN_AT = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)
FIXTURES = Path(__file__).parents[4] / "apps" / "accuracy_eval" / "tests" / "fixtures"
SCHEMA = Path(__file__).parents[4] / "packages" / "contracts" / "schema" / "accuracy.evaluated.v1.json"


class GroundTruthHandler(BaseHTTPRequestHandler):
	protocol_version = "HTTP/1.1"

	def log_message(self, format: str, *args: object) -> None:
		return

	def do_GET(self) -> None:
		files = {
			"/nrpzs.csv": ("nrpzs-places.csv", "text/csv"),
			"/ema.xlsx": (
				"ema-medicines.xlsx",
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			),
		}
		entry = files.get(self.path)
		if entry is None:
			self.send_error(404)
			return
		name, content_type = entry
		body = (FIXTURES / name).read_bytes()
		self.send_response(200)
		self.send_header("Content-Type", content_type)
		self.send_header("Content-Length", str(len(body)))
		self.end_headers()
		self.wfile.write(body)


@pytest.fixture
def ground_truth_origin() -> Iterator[str]:
	server = ThreadingHTTPServer(("127.0.0.1", 0), GroundTruthHandler)
	thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.005}, daemon=True)
	thread.start()
	try:
		yield f"http://127.0.0.1:{server.server_address[1]}"
	finally:
		server.shutdown()
		server.server_close()
		thread.join(timeout=5)


@pytest.fixture
def eval_settings(pipeline: Pipeline, settings: Settings, ground_truth_origin: str, tmp_path: Path) -> EvalSettings:
	return EvalSettings(
		database_url=str(settings.database_url),
		aws_endpoint_url=pipeline.endpoint,
		event_bus_name=pipeline.bus,
		nrpzs_ground_truth_url=AnyUrl(f"{ground_truth_origin}/nrpzs.csv"),
		ema_ground_truth_url=AnyUrl(f"{ground_truth_origin}/ema.xlsx"),
		result_path=tmp_path / "accuracy.evaluated.v1.jsonl",
		allow_loopback_http_for_tests=True,
		run_window_minutes=15,
		retry_attempts=1,
	)


@pytest.fixture
def ingest_client(pipeline: Pipeline, monkeypatch: pytest.MonkeyPatch) -> TestClient:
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


def provider(
	ico: str,
	place: str,
	name: str,
	district: str,
	municipality: str,
	postal: str,
	region: str,
	provider_type: str = "Samostatná ordinace lékaře specialisty",
) -> dict[str, Any]:
	return {
		"ico": ico,
		"place_of_care_id": place,
		"name": name,
		"provider_type": provider_type,
		"specialties": ["interní"],
		"address": {
			"region": region,
			"district": district,
			"municipality": municipality,
			"postal_code": postal,
		},
	}


def medicine(
	product_number: str,
	name: str,
	substance: str,
	atc: str,
	holder: str,
	areas: list[str],
	authorised_on: str | None = "2009-08-02",
	status: str = "authorised",
) -> dict[str, Any]:
	return {
		"product_number": product_number,
		"name": name,
		"active_substance": substance,
		"therapeutic_areas": areas,
		"atc_code": atc,
		"authorisation_status": status,
		"authorised_on": authorised_on,
		"marketing_authorisation_holder": holder,
		"epar_url": "https://www.ema.europa.eu/en/medicines/human/EPAR/afinitor",
		"acknowledgement": {
			"source": "ema",
			"licence": "EMA legal notice",
			"notice_url": "https://www.ema.europa.eu/en/about-us/legal-notice",
			"credited_to": "European Medicines Agency",
		},
	}


def _post(client: TestClient, path: str, crawled_at: datetime, records: list[dict[str, Any]]) -> None:
	response = client.post(
		path,
		headers={"x-ingest-token": TOKEN},
		json={"crawled_at": crawled_at.isoformat(), "records": records},
	)
	assert response.status_code == 202, response.text


def _drain_accuracy(pipeline: Pipeline) -> dict[str, Any]:
	sqs = pipeline.client("sqs")
	deadline = time.monotonic() + 20
	while time.monotonic() < deadline:
		messages = sqs.receive_message(QueueUrl=pipeline.accuracy_queue, MaxNumberOfMessages=1, WaitTimeSeconds=2).get(
			"Messages", []
		)
		if messages:
			message = messages[0]
			sqs.delete_message(QueueUrl=pipeline.accuracy_queue, ReceiptHandle=message["ReceiptHandle"])
			return cast("dict[str, Any]", json.loads(message["Body"]))
	raise AssertionError("no accuracy.evaluated event reached the queue")


def test_fixture_crawl_to_known_accuracy_answer(
	pipeline: Pipeline,
	ingest_client: TestClient,
	settings: Settings,
	eval_settings: EvalSettings,
	db: Any,
) -> None:
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})

	# Two NRPZS places of the ground truth: one agrees on every compared field, one has a wrong name.
	_post(
		ingest_client,
		"/ingest",
		RUN_AT - timedelta(minutes=5),
		[
			provider(
				"22161872",
				"263864",
				"  ORL-Albrecht   s.r.o. ",
				"Jindřichův Hradec",
				"Třeboň",
				"37901",
				"Jihočeský kraj",
			),
		],
	)
	_post(
		ingest_client,
		"/ingest",
		RUN_AT - timedelta(minutes=45),
		[
			provider(
				"00849197",
				"140538",
				"CENTRUM OSTRUVEEK",
				"Olomouc",
				"Olomouc",
				"77900",
				"Olomoucký kraj",
				"Centrum komplexní péče o děti",
			),
		],
	)
	# A non-numeric place ID is a valid natural key on both sides: this row matches a ground-truth row.
	_post(
		ingest_client,
		"/ingest",
		RUN_AT - timedelta(minutes=10),
		[
			provider(
				"22161872",
				"P1",
				"P1 Clinic",
				"Jindřichův Hradec",
				"Třeboň",
				"37901",
				"Jihočeský kraj",
			),
		],
	)
	# A database key absent from the ground truth, crawled two days before the run.
	_post(
		ingest_client,
		"/ingest",
		RUN_AT - timedelta(days=2),
		[provider("27082512", "P2", "Extra", "Praha", "Praha", "15000", "Hlavní město Praha")],
	)
	# Two EMA medicines of the ground truth: one agrees, one has a wrong name.
	_post(
		ingest_client,
		"/ingest/medicines",
		RUN_AT - timedelta(minutes=5),
		[
			medicine(
				"EMEA/H/C/001038",
				"Afinitor",
				"everolimus",
				"L01XE10",
				"Novartis Europharm Limited",
				["Carcinoma, Renal Cell", "Breast Neoplasms"],
			)
		],
	)
	_post(
		ingest_client,
		"/ingest/medicines",
		RUN_AT - timedelta(minutes=45),
		[
			medicine(
				"EMEA/H/C/006327",
				"Aqneursa v2",
				"L-acetylleucine",
				"N07XX27",
				"Intrabio Ireland Limited",
				["Niemann-Pick Disease, Type C"],
				"2026-01-19",
			)
		],
	)
	# A refused medicine with no marketing authorisation date: absent on both sides, so the field agrees.
	_post(
		ingest_client,
		"/ingest/medicines",
		RUN_AT - timedelta(minutes=10),
		[
			medicine(
				"EMEA/H/C/009999",
				"Refused medicine",
				"novel substance",
				"N07XX99",
				"Novartis Europharm Limited",
				["Rare diseases"],
				None,
				"refused",
			)
		],
	)
	for _ in range(7):
		assert _consume(pipeline, settings)["batchItemFailures"] == []

	assert query(db, "SELECT count(*) FROM providers") == [(4,)]
	assert query(db, "SELECT count(*) FROM medicines") == [(3,)]

	result = eval_handler.evaluate(
		eval_settings,
		db,
		pipeline.client("events"),
		run_id="fixture-run",
		run_at=RUN_AT,
		fetch=download,
	)

	envelope = _drain_accuracy(pipeline)
	assert envelope["detail-type"] == result.type == ACCURACY_EVALUATED_V1_TYPE
	AccuracyEvaluatedEvent.model_validate(envelope["detail"])
	Draft202012Validator(json.loads(SCHEMA.read_text(encoding="utf-8"))).validate(envelope["detail"])

	nrpzs = result.data.sources["nrpzs"]
	ema = result.data.sources["ema"]
	assert result.data.run_id == "fixture-run"
	assert result.data.run_date == "2026-12-01"
	assert (nrpzs.ground_truth_keys, nrpzs.matched_keys, nrpzs.missing_keys, nrpzs.extra_keys) == (5, 3, 2, 1)
	assert nrpzs.completeness == 0.6
	assert nrpzs.rejected_truth_rows == 0
	assert nrpzs.field_accuracy == {
		"name": 2 / 3,
		"provider_type": 1.0,
		"address.municipality": 1.0,
		"address.postal_code": 1.0,
		"address.district": 1.0,
		"address.region": 1.0,
	}
	assert (
		nrpzs.freshness.records,
		nrpzs.freshness.within_run_window,
		nrpzs.freshness.under_one_hour,
		nrpzs.freshness.under_one_day,
		nrpzs.freshness.older,
	) == (4, 2, 1, 0, 1)
	assert nrpzs.freshness.within_run_window_share == 0.5

	assert (ema.ground_truth_keys, ema.matched_keys, ema.missing_keys, ema.extra_keys) == (5, 3, 2, 0)
	assert ema.completeness == 0.6
	assert ema.rejected_truth_rows == 0
	assert ema.field_accuracy == {
		"name": 2 / 3,
		"active_substance": 1.0,
		"authorisation_status": 1.0,
		"authorised_on": 1.0,
		"marketing_authorisation_holder": 1.0,
		"atc_code": 1.0,
		"therapeutic_areas": 1.0,
	}
	assert (
		ema.freshness.records,
		ema.freshness.within_run_window,
		ema.freshness.under_one_hour,
		ema.freshness.under_one_day,
		ema.freshness.older,
	) == (3, 2, 1, 0, 0)
	assert ema.freshness.within_run_window_share == 2 / 3

	files: tuple[tuple[Literal["nrpzs", "ema"], str], ...] = (
		("nrpzs", "nrpzs-places.csv"),
		("ema", "ema-medicines.xlsx"),
	)
	for source, name in files:
		identity = result.data.ground_truth[source]
		payload = (FIXTURES / name).read_bytes()
		assert identity.sha256 == "sha256:" + hashlib.sha256(payload).hexdigest()
		assert identity.size_bytes == len(payload)
		assert identity.acknowledgement.source == source

	lines = eval_settings.result_path.read_text(encoding="utf-8").splitlines()
	assert len(lines) == 1
	assert AccuracyEvaluatedEvent.model_validate(json.loads(lines[0])).data.run_id == "fixture-run"

	# The same seam with an empty ground truth: n/a is serialized as an explicit null on both sides, and the
	# published schema still accepts the event.
	schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
	empty_metrics = {
		source: eval_metrics.compute_metrics(
			source=source,
			ground_truth=[],
			stored=[],
			fields=eval_fields.NRPZS_FIELDS if source == "nrpzs" else eval_fields.EMA_FIELDS,
			run_at=RUN_AT,
			window_start=RUN_AT - timedelta(minutes=15),
			window_end=RUN_AT,
		)
		for source in ("nrpzs", "ema")
	}
	empty_files = {
		source: ground_truth_file(
			DownloadedFile(
				source,
				f"https://example.invalid/{source}",
				CSV_CONTENT_TYPE if source == "nrpzs" else XLSX_CONTENT_TYPE,
				1,
				"sha256:" + "a" * 64,
				RUN_AT,
				io.BytesIO(b""),
			),
			"nrpzs-csv" if source == "nrpzs" else "ema-xlsx",
			CSV_CONTENT_TYPE if source == "nrpzs" else XLSX_CONTENT_TYPE,
		)
		for source in ("nrpzs", "ema")
	}
	empty_event = build_evaluated_event(
		event_id="accuracy:empty-ground-truth",
		run_id="fixture-run",
		run_date=RUN_AT.date().isoformat(),
		run_window_start=RUN_AT - timedelta(minutes=15),
		run_window_end=RUN_AT,
		evaluated_at=RUN_AT,
		sources=empty_metrics,
		files=empty_files,
	)
	empty_detail = json.loads(event_detail(empty_event))
	for source in ("nrpzs", "ema"):
		assert empty_detail["data"]["sources"][source]["completeness"] is None
		assert empty_detail["data"]["sources"][source]["freshness"]["within_run_window_share"] is None
	assert "traceparent" not in empty_detail
	Draft202012Validator(schema).validate(empty_detail)
	AccuracyEvaluatedEvent.model_validate(empty_detail)


def test_a_finished_crawl_starts_the_evaluation_and_leaves_one_stored_result(
	pipeline: Pipeline,
	ingest_client: TestClient,
	settings: Settings,
	eval_settings: EvalSettings,
	ground_truth_origin: str,
	db: Any,
	monkeypatch: pytest.MonkeyPatch,
) -> None:
	"""One crawl on floci: records -> normalizer, then crawl.finished -> bus -> queue -> staging -> evaluator -> S3.

	The two Lambda handlers run in this process, as the other seams run the normalizer's: the test hands them the
	message the queue delivered and the payload the staging function sends (the CDK tests pin the wiring: rule, delay
	queue, event source mapping and roles). The database password comes from an SSM SecureString on floci, read by
	the same shared helper the normalizer uses.
	"""
	settings = settings.model_copy(update={"aws_endpoint_url": pipeline.endpoint, "event_bus_name": pipeline.bus})
	crawled_at = datetime.now(UTC) - timedelta(minutes=1)
	_post(
		ingest_client,
		"/ingest",
		crawled_at,
		[
			provider(
				"22161872", "263864", "ORL-Albrecht s.r.o.", "Jindřichův Hradec", "Třeboň", "37901", "Jihočeský kraj"
			)
		],
	)
	_post(
		ingest_client,
		"/ingest/medicines",
		crawled_at,
		[
			medicine(
				"EMEA/H/C/001038",
				"Afinitor",
				"everolimus",
				"L01XE10",
				"Novartis Europharm Limited",
				["Carcinoma, Renal Cell"],
			)
		],
	)
	for _ in range(2):
		assert _consume(pipeline, settings)["batchItemFailures"] == []
	assert query(db, "SELECT count(*) FROM providers") == [(1,)]

	crawl_id = "3f8e0f8e-9c3e-4a6e-8d0a-1c7f2a9b5e10"
	response = ingest_client.post(
		"/ingest/finished",
		headers={"x-ingest-token": TOKEN},
		json={
			"crawl_id": crawl_id,
			"crawled_at": crawled_at.isoformat(),
			"finished_at": datetime.now(UTC).isoformat(),
			"providers_sent": 1,
			"medicines_sent": 1,
		},
	)
	assert response.status_code == 202, response.text

	# The trigger: the notice reached its queue as a CloudEvent that names the contract; the normalizer's got none.
	message = receive(pipeline, pipeline.finished_queue)
	assert message is not None, "crawl.finished did not reach the evaluation queue"
	finished = CrawlFinishedEvent.model_validate_json(message["Body"])
	assert finished.data.crawl_id == crawl_id
	sqs = pipeline.client("sqs")
	assert sqs.receive_message(QueueUrl=pipeline.ingest_queue, WaitTimeSeconds=1).get("Messages", []) == []

	# The password is an SSM SecureString, read by the shared helper; the DSN carries none.
	ssm = pipeline.client("ssm")
	parameter = f"/proxyloom/database-password-{uuid.uuid4().hex[:8]}"
	ssm.put_parameter(Name=parameter, Value="proxyloom", Type="SecureString")
	url = urlsplit(str(eval_settings.database_url))
	passwordless = str(eval_settings.database_url).replace(f":{url.password}@", "@")
	eval_settings = eval_settings.model_copy(
		update={
			"database_url": type(eval_settings.database_url)(passwordless),
			"database_password_parameter": parameter,
			"result_bucket": pipeline.bucket,
			"evaluator_function_name": "proxyloom-demo-accuracy-eval",
		}
	)
	invocations: list[dict[str, Any]] = []

	class RecordingLambda:
		def invoke(self, **kwargs: Any) -> dict[str, Any]:
			invocations.append(kwargs)
			return {"StatusCode": 202}

	real_client = eval_handler._client
	monkeypatch.setattr(eval_handler, "get_settings", lambda: eval_settings)
	monkeypatch.setattr(
		eval_handler,
		"_client",
		lambda service, s: RecordingLambda() if service == "lambda" else real_client(service, s),
	)

	assert eval_handler.stage_handler({"Records": [{"messageId": message["MessageId"], "body": message["Body"]}]}) == {
		"started": 1
	}
	s3 = pipeline.client("s3")
	staged_keys = {
		obj["Key"] for obj in s3.list_objects_v2(Bucket=pipeline.bucket, Prefix=f"ground-truth/{crawl_id}/")["Contents"]
	}
	assert staged_keys == {f"ground-truth/{crawl_id}/nrpzs", f"ground-truth/{crawl_id}/ema"}
	[invocation] = invocations
	assert invocation["InvocationType"] == "Event"

	returned = eval_handler.evaluate_handler(json.loads(invocation["Payload"]))

	# The stored result: one object per evaluation, the event as published, valid against the published schema.
	stored = json.loads(s3.get_object(Bucket=pipeline.bucket, Key=f"accuracy/{crawl_id}.json")["Body"].read())
	assert stored == returned
	Draft202012Validator(json.loads(SCHEMA.read_text(encoding="utf-8"))).validate(stored)
	assert AccuracyEvaluatedEvent.model_validate(stored).data.run_id == crawl_id
	assert stored["data"]["sources"]["nrpzs"]["matched_keys"] == 1
	assert stored["data"]["sources"]["ema"]["matched_keys"] == 1
	assert stored["data"]["ground_truth"]["nrpzs"]["url"].startswith(ground_truth_origin)
	published = _drain_accuracy(pipeline)["detail"]
	assert published["id"] == f"accuracy:{crawl_id}"
	assert published["data"] == stored["data"]
