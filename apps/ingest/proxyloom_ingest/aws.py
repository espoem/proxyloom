"""AWS client helpers for the ingest service (S3, EventBridge, SSM)."""

from typing import Any

import boto3  # type: ignore[import-untyped]

from proxyloom_ingest.settings import Settings


def _client(service: str, settings: Settings) -> Any:
	kwargs: dict[str, Any] = {"region_name": settings.aws_region}
	if settings.aws_endpoint_url:
		kwargs["endpoint_url"] = settings.aws_endpoint_url
	return boto3.client(service, **kwargs)


def s3_client(settings: Settings) -> Any:
	return _client("s3", settings)


def events_client(settings: Settings) -> Any:
	return _client("events", settings)


def ssm_client(settings: Settings) -> Any:
	return _client("ssm", settings)


def fetch_ingest_token(settings: Settings) -> str:
	if settings.ingest_token:
		return settings.ingest_token
	response = ssm_client(settings).get_parameter(Name=settings.ssm_parameter_name, WithDecryption=True)
	return str(response["Parameter"]["Value"])


# EventBridge PutEvents accepts at most 10 entries per call.
PUT_EVENTS_MAX_ENTRIES = 10


def put_events_checked(client: Any, entries: list[dict[str, Any]]) -> None:
	"""PutEvents in chunks of 10 and raise when any entry failed (the API reports that without raising)."""
	for start in range(0, len(entries), PUT_EVENTS_MAX_ENTRIES):
		response = client.put_events(Entries=entries[start : start + PUT_EVENTS_MAX_ENTRIES])
		if response.get("FailedEntryCount", 0):
			raise RuntimeError("EventBridge rejected entries")
