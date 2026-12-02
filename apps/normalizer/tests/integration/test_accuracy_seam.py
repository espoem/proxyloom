"""Pipeline seam: fixture crawl records → ingest → EventBridge → SQS → normalizer → accuracy-eval.

The crawl-through-rotator leg is covered by `apps/actor/src/main.integration.spec.ts` (tinyproxy → fixture site).
This test starts where that one ends: it posts the crawled records with their crawl timestamps, checks the
normalized database the normalizer produced, and asserts the known-answer accuracy event against recorded excerpts
of the two official ground-truth file formats served over loopback HTTP.
"""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import Any, Literal, cast

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
from pydantic import AnyUrl

from proxyloom_accuracy_eval import handler as eval_handler
from proxyloom_accuracy_eval.ground_truth import download
from proxyloom_accuracy_eval.settings import Settings as EvalSettings
from proxyloom_contracts.accuracy import ACCURACY_EVALUATED_V1_TYPE, AccuracyEvaluatedEvent
from proxyloom_ingest import main as ingest_main
from proxyloom_ingest.settings import Settings as IngestSettings
from proxyloom_normalizer.settings import Settings

from .conftest import Pipeline, query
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
	thread = Thread(target=server.serve_forever, daemon=True)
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
	authorised_on: str = "2009-08-02",
) -> dict[str, Any]:
	return {
		"product_number": product_number,
		"name": name,
		"active_substance": substance,
		"therapeutic_areas": areas,
		"atc_code": atc,
		"authorisation_status": "authorised",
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
	# A database key absent from the ground truth, crawled two days before the run.
	_post(
		ingest_client,
		"/ingest",
		RUN_AT - timedelta(days=2),
		[provider("27082512", "P1", "Extra", "Praha", "Praha", "15000", "Hlavní město Praha")],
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
	for _ in range(5):
		assert _consume(pipeline, settings)["batchItemFailures"] == []

	assert query(db, "SELECT count(*) FROM providers") == [(3,)]
	assert query(db, "SELECT count(*) FROM medicines") == [(2,)]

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
	assert (nrpzs.ground_truth_keys, nrpzs.matched_keys, nrpzs.missing_keys, nrpzs.extra_keys) == (4, 2, 2, 1)
	assert nrpzs.completeness == 0.5
	assert nrpzs.field_accuracy == {
		"name": 0.5,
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
	) == (3, 1, 1, 0, 1)
	assert nrpzs.freshness.within_run_window_share == 1 / 3

	assert (ema.ground_truth_keys, ema.matched_keys, ema.missing_keys, ema.extra_keys) == (4, 2, 2, 0)
	assert ema.completeness == 0.5
	assert ema.field_accuracy == {
		"name": 0.5,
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
	) == (2, 1, 1, 0, 0)
	assert ema.freshness.within_run_window_share == 0.5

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
