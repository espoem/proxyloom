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
