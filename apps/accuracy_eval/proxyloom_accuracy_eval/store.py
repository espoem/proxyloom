"""Read the normalized state from Postgres in bounded batches."""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any
from urllib.parse import unquote

import pg8000  # type: ignore[import-untyped]

from proxyloom_accuracy_eval.metrics import StoredRow
from proxyloom_accuracy_eval.settings import Settings

_PLAINTEXT_SSLMODES = {"disable", "allow", "prefer"}
BATCH_SIZE = 500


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


def _json(value: Any) -> dict[str, Any]:
	return json.loads(value) if isinstance(value, str) else dict(value)


def _batches(conn: Any, sql: str) -> Iterator[tuple[Any, ...]]:
	with conn.cursor() as cursor:
		cursor.execute(sql)
		while True:
			rows = cursor.fetchmany(BATCH_SIZE)
			if not rows:
				break
			yield from rows


def read_providers(conn: Any) -> Iterator[StoredRow]:
	"""One row per NRPZS place of care, with the ingest crawl time as ``crawled_at``."""
	for key, record, crawled_at in _batches(
		conn, "SELECT natural_key, provider_json, source_event_time FROM providers"
	):
		yield StoredRow(natural_key=key, record=_json(record), crawled_at=crawled_at)


def read_medicines(conn: Any) -> Iterator[StoredRow]:
	"""One row per EMA product number, with the ingest crawl time as ``crawled_at``."""
	for key, record, crawled_at in _batches(
		conn, "SELECT natural_key, medicine_json, source_event_time FROM medicines"
	):
		yield StoredRow(natural_key=key, record=_json(record), crawled_at=crawled_at)
