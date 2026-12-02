"""Postgres access for the normalizer, using the shared runtime connection helper."""

from __future__ import annotations

from typing import Any

from proxyloom_normalizer.settings import Settings
from proxyloom_runtime.db import connect as _connect


def connect(settings: Settings) -> Any:
	"""Open the connection described by this app's ``Settings``."""
	return _connect(settings.database_url)
