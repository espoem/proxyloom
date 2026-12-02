"""The stored side is read in bounded pages, never as one buffered Postgres result."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from proxyloom_accuracy_eval.store import BATCH_SIZE, read_medicines, read_providers

RUN_AT = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)


class FakeCursor:
	def __init__(self, rows: list[tuple[str, str, datetime]]) -> None:
		self.rows = rows
		self.calls: list[tuple[str, tuple[Any, ...]]] = []
		self.pending: list[tuple[str, str, datetime]] = []
		self.closed = False

	def execute(self, sql: str, params: tuple[Any, ...]) -> None:
		self.calls.append((sql, params))
		assert params[1] == BATCH_SIZE
		self.pending = [row for row in self.rows if row[0] > params[0]][: params[1]]

	def fetchmany(self, size: int) -> list[tuple[str, str, datetime]]:
		assert size == BATCH_SIZE
		rows, self.pending = self.pending[:size], self.pending[size:]
		return rows

	def close(self) -> None:
		self.closed = True


class FakeConn:
	def __init__(self, rows: list[tuple[str, str, datetime]]) -> None:
		self.cursor_obj = FakeCursor(rows)

	def cursor(self) -> FakeCursor:
		return self.cursor_obj


def test_provider_rows_are_fetched_in_bounded_keyset_pages() -> None:
	rows = [(f"nrpzs:{index:04d}", '{"name": "Nemocnice"}', RUN_AT) for index in range(1_101)]
	conn = FakeConn(rows)
	result = list(read_providers(conn))
	assert len(result) == len(rows)
	assert result[0].natural_key == "nrpzs:0000"
	assert result[-1].natural_key == "nrpzs:1100"

	calls = conn.cursor_obj.calls
	assert len(calls) == 3
	assert conn.cursor_obj.closed
	for sql, params in calls:
		assert "LIMIT %s" in sql and "ORDER BY natural_key" in sql and "natural_key > %s" in sql
		assert params[1] == BATCH_SIZE
	assert calls[0][1][0] == ""
	assert calls[1][1][0] == "nrpzs:0499"
	assert calls[2][1][0] == "nrpzs:0999"


def test_medicine_rows_use_the_same_bounded_reader() -> None:
	rows = [(f"ema:EMEA/H/C/{index:06d}", '{"name": "Afinitor"}', RUN_AT) for index in range(BATCH_SIZE + 1)]
	conn = FakeConn(rows)
	result = list(read_medicines(conn))
	assert [row.natural_key for row in result] == [row[0] for row in rows]
	assert len(conn.cursor_obj.calls) == 2
	assert all(params[1] == BATCH_SIZE for _sql, params in conn.cursor_obj.calls)
