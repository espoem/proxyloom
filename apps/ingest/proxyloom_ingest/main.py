"""FastAPI application for the ingest service."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid
from collections import defaultdict, deque
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

import structlog
from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from proxyloom_contracts.cloudevent import CloudEvent
from proxyloom_contracts.provider import ProviderRecord
from proxyloom_ingest.aws import events_client, fetch_ingest_token, s3_client
from proxyloom_ingest.settings import get_settings

logger = structlog.get_logger("proxyloom.ingest")

PROBLEM_JSON = "application/problem+json"

# Fixed RFC 9457 texts. Values from the request are never echoed back.
PROBLEM_INVALID_INPUT = ("Invalid input", "The request body is not a valid batch of provider records.")
PROBLEM_UNAUTHORIZED = ("Unauthorized", "A valid ingest token is required.")
PROBLEM_RATE_LIMITED = ("Rate limited", "Too many requests.")
PROBLEM_SERVER = ("Internal error", "The request could not be processed.")

settings = get_settings()

_rate_buckets: dict[str, deque[float]] = defaultdict(deque)


def _rate_limit_key(request: Request) -> str:
	forwarded = request.headers.get("x-forwarded-for")
	if forwarded:
		return forwarded.split(",")[0].strip()
	if request.client:
		return request.client.host
	return "unknown"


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


def _check_rate_limit(request: Request) -> bool:
	key = _rate_limit_key(request)
	now = time.monotonic()
	window = 60.0
	bucket = _rate_buckets[key]
	while bucket and now - bucket[0] > window:
		bucket.popleft()
	if len(bucket) >= settings.rate_limit_per_minute:
		return False
	bucket.append(now)
	return True


app = FastAPI(title="proxyloom-ingest", version="0.0.0")


@app.middleware("http")
async def rate_limit_middleware(request: Request, call_next: Callable[[Request], Any]) -> Any:
	if request.url.path == "/ingest" and not _check_rate_limit(request):
		return _problem(status.HTTP_429_TOO_MANY_REQUESTS, *PROBLEM_RATE_LIMITED)
	response = await call_next(request)
	return response


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
	return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_INPUT)


@app.exception_handler(ValidationError)
async def pydantic_exception_handler(request: Request, exc: ValidationError) -> JSONResponse:
	return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_INPUT)


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
	logger.exception("unhandled_error", error_type=type(exc).__name__)
	return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)


def _authenticate(request: Request) -> None:
	token = (
		request.headers.get("x-ingest-token")
		or request.headers.get("authorization", "").removeprefix("Bearer ").strip()
	)
	expected = fetch_ingest_token(settings)
	if not hmac.compare_digest(token or "", expected):
		raise _AuthError()


class _AuthError(Exception):
	pass


@app.exception_handler(_AuthError)
async def auth_exception_handler(request: Request, exc: _AuthError) -> JSONResponse:
	return _problem(status.HTTP_401_UNAUTHORIZED, *PROBLEM_UNAUTHORIZED)


@app.get("/health")
async def health() -> dict[str, str]:
	return {"status": "ok"}


def _parse_payload(raw: bytes) -> list[ProviderRecord]:
	if not raw:
		raise ValueError("empty")
	try:
		data = json.loads(raw.decode("utf-8"))
	except (UnicodeDecodeError, json.JSONDecodeError) as exc:
		raise ValueError("bad json") from exc
	if isinstance(data, list):
		records_data = data
	elif isinstance(data, dict) and isinstance(data.get("records"), list):
		records_data = data["records"]
	else:
		raise ValueError("bad shape")
	try:
		return [ProviderRecord.model_validate(item) for item in records_data]
	except ValidationError as exc:
		raise ValueError("bad record") from exc


@app.post("/ingest")
async def ingest(request: Request) -> JSONResponse:
	# Auth after rate limit (middleware already ran).
	try:
		_authenticate(request)
	except _AuthError:
		return _problem(status.HTTP_401_UNAUTHORIZED, *PROBLEM_UNAUTHORIZED)

	raw = await request.body()
	try:
		records = _parse_payload(raw)
	except ValueError:
		return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_INPUT)

	if not records:
		return _problem(status.HTTP_400_BAD_REQUEST, *PROBLEM_INVALID_INPUT)

	# Store raw payload in S3, content-addressed by its bytes.
	digest = hashlib.sha256(raw).hexdigest()
	key = f"raw/{digest}.json"
	try:
		s3_client(settings).put_object(Bucket=settings.s3_bucket, Key=key, Body=raw, ContentType="application/json")
	except Exception as exc:
		logger.exception("s3_put_failed", error_type=type(exc).__name__)
		return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)

	# Put one CloudEvent per accepted record on EventBridge.
	entries: list[dict[str, Any]] = []
	for record in records:
		event = CloudEvent[ProviderRecord](
			id=str(uuid.uuid4()),
			source="https://proxyloom/ingest",
			type="cz.espoem.proxyloom.provider.record.ingested.v1",
			time=datetime.now(UTC),
			dataschema="https://raw.githubusercontent.com/espoem/proxyloom/main/packages/contracts/schema/provider.record.v1.json",
			data=record,
		)
		entries.append(
			{
				"Source": "cz.espoem.proxyloom.ingest",
				"DetailType": "provider.record.ingested",
				"Detail": json.dumps(event.model_dump(mode="json")),
				"EventBusName": settings.event_bus_name,
			}
		)
	try:
		if entries:
			events_client(settings).put_events(Entries=entries)
	except Exception as exc:
		logger.exception("eventbridge_put_failed", error_type=type(exc).__name__)
		return _problem(status.HTTP_500_INTERNAL_SERVER_ERROR, *PROBLEM_SERVER)

	return JSONResponse(
		status_code=status.HTTP_202_ACCEPTED,
		content={"accepted": len(records), "s3_key": key},
	)
