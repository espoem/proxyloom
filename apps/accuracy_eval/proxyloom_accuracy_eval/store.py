"""Read the normalized state from Postgres in bounded, keyset-paginated pages.

pg8000 buffers the whole result of ``execute`` before any ``fetchmany``, so a plain SELECT would hold every
normalized row in memory. Each page instead asks the server for at most ``BATCH_SIZE`` rows ordered by the unique
natural key; the next page starts strictly after the last key seen. Only one page is resident at a time.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any

from proxyloom_accuracy_eval.metrics import StoredRow

BATCH_SIZE = 500
PROVIDERS_SQL = (
	"SELECT natural_key, provider_json, source_event_time FROM providers "
	"WHERE natural_key > %s ORDER BY natural_key LIMIT %s"
)
MEDICINES_SQL = (
	"SELECT natural_key, medicine_json, source_event_time FROM medicines "
	"WHERE natural_key > %s ORDER BY natural_key LIMIT %s"
)


def _json(value: Any) -> dict[str, Any]:
	return json.loads(value) if isinstance(value, str) else dict(value)


def _pages(conn: Any, sql: str) -> Iterator[tuple[Any, ...]]:
	cursor = conn.cursor()
	try:
		last_key = ""
		while True:
			cursor.execute(sql, (last_key, BATCH_SIZE))
			# pg8000 buffers the result of execute before fetchmany; the LIMIT above is what bounds it.
			rows = cursor.fetchmany(BATCH_SIZE)
			if not rows:
				return
			yield from rows
			if len(rows) < BATCH_SIZE:
				return
			last_key = rows[-1][0]
	finally:
		cursor.close()


def read_providers(conn: Any) -> Iterator[StoredRow]:
	"""One row per NRPZS place of care, with the ingest crawl time as ``crawled_at``."""
	for key, record, crawled_at in _pages(conn, PROVIDERS_SQL):
		yield StoredRow(natural_key=key, record=_json(record), crawled_at=crawled_at)


def read_medicines(conn: Any) -> Iterator[StoredRow]:
	"""One row per EMA product number, with the ingest crawl time as ``crawled_at``."""
	for key, record, crawled_at in _pages(conn, MEDICINES_SQL):
		yield StoredRow(natural_key=key, record=_json(record), crawled_at=crawled_at)
