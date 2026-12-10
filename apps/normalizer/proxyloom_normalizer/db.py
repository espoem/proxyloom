"""Postgres access for the normalizer, using the shared runtime connection helper."""

from __future__ import annotations

from typing import Any

from proxyloom_normalizer.settings import Settings
from proxyloom_runtime.db import connect_with_ssm_password


def connect(settings: Settings) -> Any:
	"""Open the connection described by this app's ``Settings``."""
	return connect_with_ssm_password(
		settings.database_url,
		parameter=settings.database_password_parameter,
		region=settings.aws_region,
		endpoint_url=settings.aws_endpoint_url,
	)
