"""Postgres access for the normalizer."""

from typing import Any
from urllib.parse import unquote

import pg8000  # type: ignore[import-untyped]

from proxyloom_normalizer.settings import Settings

_PLAINTEXT_SSLMODES = {"disable", "allow", "prefer"}


def connect(settings: Settings) -> Any:
	url = settings.database_url
	host = url.hosts()[0]
	sslmode = dict(url.query_params()).get("sslmode", "disable")
	return pg8000.connect(
		user=unquote(host["username"] or ""),
		password=unquote(host["password"] or ""),
		host=host["host"] or "localhost",
		port=host["port"] or 5432,
		database=(url.path or "/").lstrip("/"),
		ssl_context=None if sslmode in _PLAINTEXT_SSLMODES else True,
	)
