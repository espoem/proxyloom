"""AWS client helpers for the ingest service (S3, EventBridge, SSM)."""

import time
from collections.abc import Callable
from functools import cache
from typing import Any

import boto3  # type: ignore[import-untyped]

from proxyloom_ingest.settings import Settings


@cache
def _client(service: str, region: str, endpoint_url: str | None) -> Any:
	"""One client per service and target for the life of the process (boto3 clients are thread-safe)."""
	kwargs: dict[str, Any] = {"region_name": region}
	if endpoint_url:
		kwargs["endpoint_url"] = endpoint_url
	return boto3.client(service, **kwargs)


def s3_client(settings: Settings) -> Any:
	return _client("s3", settings.aws_region, settings.aws_endpoint_url)


def events_client(settings: Settings) -> Any:
	return _client("events", settings.aws_region, settings.aws_endpoint_url)


def ssm_client(settings: Settings) -> Any:
	return _client("ssm", settings.aws_region, settings.aws_endpoint_url)


# parameter name -> (token, monotonic expiry)
_token_cache: dict[str, tuple[str, float]] = {}


def fetch_ingest_token(settings: Settings, *, clock: Callable[[], float] = time.monotonic) -> str:
	"""The ingest token: the env override, else SSM, cached for `token_cache_ttl_seconds`.

	A rotated token takes effect after the TTL. A failed refresh raises; an expired value is never served.
	"""
	if settings.ingest_token:
		return settings.ingest_token
	now = clock()
	cached = _token_cache.get(settings.ssm_parameter_name)
	if cached is not None and now < cached[1]:
		return cached[0]
	response = ssm_client(settings).get_parameter(Name=settings.ssm_parameter_name, WithDecryption=True)
	# `aws ssm put-parameter --value file://...` stores a file byte for byte, trailing newline included.
	token = str(response["Parameter"]["Value"]).strip()
	_token_cache[settings.ssm_parameter_name] = (token, now + settings.token_cache_ttl_seconds)
	return token
