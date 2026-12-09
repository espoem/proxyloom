"""Postgres access for the normalizer, using the shared runtime connection helper."""

from __future__ import annotations

from functools import cache
from typing import Any

import boto3  # type: ignore[import-untyped]

from proxyloom_normalizer.settings import Settings
from proxyloom_runtime.db import connect as _connect


@cache
def _read_password(region: str, endpoint_url: str | None, parameter: str) -> str:
	"""The SecureString value, read once per execution environment (a rotated password needs a cold start)."""
	kwargs: dict[str, Any] = {"region_name": region}
	if endpoint_url:
		kwargs["endpoint_url"] = endpoint_url
	response = boto3.client("ssm", **kwargs).get_parameter(Name=parameter, WithDecryption=True)
	# A value stored from a file ends in a newline; RDS never accepts one in a master password, so it is not part of it.
	return str(response["Parameter"]["Value"]).rstrip("\r\n")


def connect(settings: Settings) -> Any:
	"""Open the connection described by this app's ``Settings``."""
	parameter = settings.database_password_parameter
	if parameter is None:
		return _connect(settings.database_url)
	password = _read_password(settings.aws_region, settings.aws_endpoint_url, parameter)
	return _connect(settings.database_url, password=password)
