"""Shared Postgres connection helper for the services that read or write the normalized state.

The argument is duck-typed: anything exposing ``hosts()``, ``query_params()`` and ``path`` as Pydantic's
``PostgresDsn`` does. Each app keeps its own ``Settings`` type without duplicating the driver wiring.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote

import pg8000  # type: ignore[import-untyped]

_PLAINTEXT_SSLMODES = {"disable", "allow", "prefer"}


def connect(database_url: Any) -> Any:
	"""Open a pg8000 connection from a Postgres DSN."""
	host = database_url.hosts()[0]
	sslmode = dict(database_url.query_params()).get("sslmode", "disable")
	return pg8000.connect(
		user=unquote(host["username"] or ""),
		password=unquote(host["password"] or ""),
		host=host["host"] or "localhost",
		port=host["port"] or 5432,
		database=(database_url.path or "/").lstrip("/"),
		ssl_context=None if sslmode in _PLAINTEXT_SSLMODES else True,
	)
