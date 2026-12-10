"""FastAPI application for the ingest service."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from collections import defaultdict, deque
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import structlog
from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from opentelemetry import trace
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from pydantic import BaseModel, ValidationError

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.crawl import CRAWL_FINISHED_V1_TYPE, CrawlFinishedData, crawl_finished_dataschema
from proxyloom_contracts.events import medicine_record_dataschema, provider_record_dataschema
from proxyloom_ingest.aws import events_client, fetch_ingest_token, s3_client
from proxyloom_ingest.schemas import IngestBatch, MedicineIngestBatch, RecordBatch
from proxyloom_ingest.settings import get_settings
from proxyloom_runtime.contracts import contracts_version
from proxyloom_runtime.eventbridge import put_events_checked
from proxyloom_runtime.telemetry import build_tracer_provider, current_traceparent

logger = structlog.get_logger("proxyloom.ingest")

PROBLEM_JSON = "application/problem+json"

# Fixed RFC 9457 texts. Values from the request are never echoed back.
PROBLEM_INVALID_INPUT = ("Invalid input", "The request body is not a valid batch of provider records.")
PROBLEM_INVALID_MEDICINE_INPUT = ("Invalid input", "The request body is not a valid batch of medicine records.")
PROBLEM_INVALID_CRAWL_FINISHED = ("Invalid input", "The request body is not a valid end-of-crawl notice.")
PROBLEM_TOO_LARGE = ("Payload too large", "The request body exceeds the size limit.")
PROBLEM_UNAUTHORIZED = ("Unauthorized", "A valid ingest token is required.")
PROBLEM_RATE_LIMITED = ("Rate limited", "Too many requests.")
PROBLEM_SERVER = ("Internal error", "The request could not be processed.")


@dataclass(frozen=True)
class IngestKind:
	"""What one Source's batch route accepts and the ingested event it emits."""

	path: str
	batch_model: type[RecordBatch[Any]]
	event_type: str
	# The schema file at the tag of the installed contracts release, as the upserted events pin theirs.
	dataschema: Callable[[str], str]
	invalid_problem: tuple[str, str]


PROVIDER_KIND = IngestKind(
	path="/ingest",
	batch_model=IngestBatch,
	event_type="cz.espoem.proxyloom.provider.record.ingested.v1",
	dataschema=provider_record_dataschema,
	invalid_problem=PROBLEM_INVALID_INPUT,
)
MEDICINE_KIND = IngestKind(
	path="/ingest/medicines",
	batch_model=MedicineIngestBatch,
	event_type="cz.espoem.proxyloom.medicine.record.ingested.v1",
	dataschema=medicine_record_dataschema,
	invalid_problem=PROBLEM_INVALID_MEDICINE_INPUT,
)
CRAWL_FINISHED_PATH = "/ingest/finished"
CRAWL_EVENT_SOURCE = "cz.espoem.proxyloom.crawl"
INGEST_PATHS = frozenset({PROVIDER_KIND.path, MEDICINE_KIND.path, CRAWL_FINISHED_PATH})

settings = get_settings()
tracer_provider = build_tracer_provider("proxyloom-ingest")

RATE_WINDOW_SECONDS = 60.0
# Upper bound on tracked callers. With a trusted proxy the key comes from a header, so an attacker can mint keys;
# past the bound every new caller shares one bucket instead of growing memory.
MAX_RATE_BUCKETS = 10_000
_OVERFLOW_KEY = "overflow"
_rate_buckets: dict[str, deque[float]] = defaultdict(deque)


class PayloadTooLargeError(Exception):
	pass


class BadContentLengthError(Exception):
	pass


def _rate_limit_key(request: Request) -> str:
	"""Bucket key for the caller. X-Forwarded-For counts only through the explicit trusted-proxy setting."""
	hops = settings.trusted_proxy_hops
	if hops > 0:
		entries = [
			entry.strip()
			for line in request.headers.getlist("x-forwarded-for")
			for entry in line.split(",")
			if entry.strip()
		]
		if len(entries) >= hops:
			return entries[-hops]
	if request.client:
		return request.client.host
	return "unknown"


def _invalid_problem_for(request: Request) -> tuple[str, str]:
	"""The invalid-input text of the route the request went to, so the client is told which records to fix."""
	path = request.url.path
	if path == MEDICINE_KIND.path:
		return MEDICINE_KIND.invalid_problem
	if path == CRAWL_FINISHED_PATH:
		return PROBLEM_INVALID_CRAWL_FINISHED
	return PROVIDER_KIND.invalid_problem


def _problem(status_code: int, title: str, detail: str) -> JSONResponse:
	return JSONResponse(
		status_code=status_code,
		media_type=PROBLEM_JSON,
		content={
			"type": "about:blank",
			"title": title,
			"status": status_code,
			"detail": detail,
		},
	)


def _evict_expired_buckets(now: float) -> None:
	"""Drop every bucket whose newest request is older than the window, so idle callers cost no memory."""
	for key in [key for key, bucket in _rate_buckets.items() if not bucket or now - bucket[-1] > RATE_WINDOW_SECONDS]:
		del _rate_buckets[key]


def _check_rate_limit(request: Request) -> bool:
	key = _rate_limit_key(request)
	now = time.monotonic()
	if key not in _rate_buckets and len(_rate_buckets) >= MAX_RATE_BUCKETS:
		_evict_expired_buckets(now)
		if len(_rate_buckets) >= MAX_RATE_BUCKETS:
			key = _OVERFLOW_KEY
	bucket = _rate_buckets[key]
	while bucket and now - bucket[0] > RATE_WINDOW_SECONDS:
		bucket.popleft()
	if len(bucket) >= settings.rate_limit_per_minute:
		return False
	bucket.append(now)
	return True


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
	yield
	# Flush buffered spans on every clean shutdown.
	tracer_provider.shutdown()


# No interactive docs or schema route: the Function URL is public, and only /health and /ingest* are meant to be.
app = FastAPI(
	title="proxyloom-ingest", version="0.0.0", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
)
# The provider is passed explicitly: build_tracer_provider does not register a global one.
FastAPIInstrumentor.instrument_app(app, tracer_provider=tracer_provider, excluded_urls="health")


class DropUnauthenticatedTraceContext:
	"""Start a new trace for a caller that has not authenticated.

	The instrumentation makes the server span a child of the incoming `traceparent` and honours its sampling flag, so
	an anonymous caller could attach spans to a chosen trace or force sampling. The instrumentation wraps the whole
	middleware stack, so this wraps the stack the instrumentation built (see below) and removes the trace headers
	until the token check passes.
	"""

	def __init__(self, inner: Any) -> None:
		self.inner = inner

	async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
		if scope["type"] == "http" and scope["path"] in INGEST_PATHS and not _is_authenticated(Request(scope)):
			scope["headers"] = [(name, value) for name, value in scope["headers"] if name not in TRACE_HEADERS]
		await self.inner(scope, receive, send)


TRACE_HEADERS = frozenset({b"traceparent", b"tracestate"})
_instrumented_stack = app.build_middleware_stack
app.build_middleware_stack = lambda: DropUnauthenticatedTraceContext(_instrumented_stack())  # type: ignore[method-assign]


@app.middleware("http")
async def rate_limit_middleware(request: Request, call_next: Callable[[Request], Any]) -> Any:
	if request.url.path in INGEST_PATHS and not _check_rate_limit(request):
		return _problem(status.HTTP_429_TOO_MANY_REQUESTS, *PROBLEM_RATE_LIMITED)
	response = await call_next(request)
	return response


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
	return _problem(status.HTTP_400_BAD_REQUEST, *_invalid_problem_for(request))


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
	logger.exception("unhandled_error", error_type=type(exc).__name__)
	return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)


def _bearer_token(authorization: str) -> str:
	"""The credential of an `Authorization: Bearer` header; the scheme name is case-insensitive (RFC 9110)."""
	scheme, _, credential = authorization.strip().partition(" ")
	return credential.strip() if scheme.lower() == "bearer" else ""


def _is_authenticated(request: Request) -> bool:
	token = request.headers.get("x-ingest-token") or _bearer_token(request.headers.get("authorization", ""))
	expected = fetch_ingest_token(settings)
	if not token or not expected:
		return False
	# Compare bytes: compare_digest raises TypeError on non-ASCII str.
	return hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))


@app.get("/health")
async def health() -> dict[str, str]:
	return {"status": "ok"}


async def _read_body_capped(request: Request, limit: int) -> bytes:
	"""Read the body, refusing early on a declared Content-Length and again while streaming."""
	declared = request.headers.get("content-length")
	if declared is not None:
		if not (declared.isascii() and declared.isdigit()):
			raise BadContentLengthError
		# An absurdly long digit string would hit the int-conversion limit; it is over the cap anyway.
		if len(declared) > 12 or int(declared) > limit:
			raise PayloadTooLargeError
	chunks: list[bytes] = []
	size = 0
	async for chunk in request.stream():
		size += len(chunk)
		if size > limit:
			raise PayloadTooLargeError
		chunks.append(chunk)
	return b"".join(chunks)


def _ingested_entry(
	kind: IngestKind, record: BaseModel, event_id: str, crawled_at: datetime, traceparent: str | None
) -> dict[str, Any]:
	event = CloudEvent[BaseModel](
		id=event_id,
		source="https://proxyloom/ingest",
		type=kind.event_type,
		time=crawled_at,
		dataschema=kind.dataschema(contracts_version()),
		traceparent=traceparent,
		data=record,
	)
	return {
		"Source": "cz.espoem.proxyloom.ingest",
		"DetailType": kind.event_type,
		"Detail": json.dumps(event.model_dump(mode="json", exclude_none=True, serialize_as_any=True)),
		"EventBusName": settings.event_bus_name,
	}


async def _ingest(request: Request, kind: IngestKind) -> JSONResponse:
	# The rate-limit middleware already ran; authenticate before reading the body.
	if not _is_authenticated(request):
		return _problem(status.HTTP_401_UNAUTHORIZED, *PROBLEM_UNAUTHORIZED)

	try:
		raw = await _read_body_capped(request, settings.max_body_bytes)
	except PayloadTooLargeError:
		return _problem(status.HTTP_413_CONTENT_TOO_LARGE, *PROBLEM_TOO_LARGE)
	except BadContentLengthError:
		return _problem(status.HTTP_400_BAD_REQUEST, *kind.invalid_problem)

	try:
		batch = kind.batch_model.model_validate_json(raw)
	except ValidationError:
		return _problem(status.HTTP_400_BAD_REQUEST, *kind.invalid_problem)

	if batch.crawled_at > datetime.now(UTC) + timedelta(seconds=settings.max_clock_skew_seconds):
		return _problem(status.HTTP_400_BAD_REQUEST, *kind.invalid_problem)

	# Store raw payload in S3, content-addressed by its bytes.
	digest = hashlib.sha256(raw).hexdigest()
	key = f"raw/{digest}.json"

	# FastAPIInstrumentor made the server span from the incoming traceparent; the emitted events continue it.
	trace.get_current_span().set_attribute("proxyloom.records", len(batch.records))
	try:
		s3_client(settings).put_object(Bucket=settings.s3_bucket, Key=key, Body=raw, ContentType="application/json")
	except Exception as exc:
		logger.exception("s3_put_failed", error_type=type(exc).__name__)
		return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)

	# One CloudEvent per accepted record. The ordering key is (time, id) = (the run's crawl time, the record's
	# position in the run), both supplied by the producer: this instance's clock never decides which record wins.
	traceparent = current_traceparent()
	entries = [
		_ingested_entry(
			kind, record, f"{batch.sequence_start + index:012d}-{digest[:16]}", batch.crawled_at, traceparent
		)
		for index, record in enumerate(batch.records)
	]
	try:
		put_events_checked(events_client(settings), entries)
	except Exception as exc:
		logger.exception("eventbridge_put_failed", error_type=type(exc).__name__)
		return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)

	return JSONResponse(
		status_code=status.HTTP_202_ACCEPTED,
		content={"accepted": len(batch.records), "s3_key": key},
	)


@app.post(PROVIDER_KIND.path)
async def ingest(request: Request) -> JSONResponse:
	return await _ingest(request, PROVIDER_KIND)


@app.post(MEDICINE_KIND.path)
async def ingest_medicines(request: Request) -> JSONResponse:
	return await _ingest(request, MEDICINE_KIND)


@app.post(CRAWL_FINISHED_PATH)
async def crawl_finished(request: Request) -> JSONResponse:
	"""The Actor's last call of a run: becomes `crawl.finished.v1`, which starts the accuracy evaluation (ADR 0013)."""
	if not _is_authenticated(request):
		return _problem(status.HTTP_401_UNAUTHORIZED, *PROBLEM_UNAUTHORIZED)
	try:
		raw = await _read_body_capped(request, settings.max_body_bytes)
	except PayloadTooLargeError:
		return _problem(status.HTTP_413_CONTENT_TOO_LARGE, *PROBLEM_TOO_LARGE)
	except BadContentLengthError:
		return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_CRAWL_FINISHED)
	try:
		data = CrawlFinishedData.model_validate_json(raw)
	except ValidationError:
		return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_CRAWL_FINISHED)
	if data.finished_at > datetime.now(UTC) + timedelta(seconds=settings.max_clock_skew_seconds):
		return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_CRAWL_FINISHED)
	event = CloudEvent[CrawlFinishedData](
		id=f"crawl:{data.crawl_id}",
		source="https://proxyloom/ingest",
		type=CRAWL_FINISHED_V1_TYPE,
		time=data.finished_at,
		dataschema=crawl_finished_dataschema(contracts_version()),
		traceparent=current_traceparent(),
		data=data,
	)
	entry = {
		# Not the record events' source: the normalizer's rules match `cz.espoem.proxyloom.ingest` only.
		"Source": CRAWL_EVENT_SOURCE,
		"DetailType": CRAWL_FINISHED_V1_TYPE,
		"Detail": json.dumps(event.model_dump(mode="json", exclude_none=True)),
		"EventBusName": settings.event_bus_name,
	}
	try:
		put_events_checked(events_client(settings), [entry])
	except Exception as exc:
		logger.exception("eventbridge_put_failed", error_type=type(exc).__name__)
		return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)
	return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content={"crawl_id": data.crawl_id})
