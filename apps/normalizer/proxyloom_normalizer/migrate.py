"""Apply the SQL migrations once, serialized by an advisory lock.

Run it as a deploy step (`python -m proxyloom_normalizer.migrate`); the Lambda handler never issues DDL.
"""

from importlib import resources
from typing import Any

from proxyloom_normalizer.db import connect
from proxyloom_normalizer.settings import get_settings

# Arbitrary constant shared by every migrator; "pxlm" in ASCII.
MIGRATION_LOCK_KEY = 0x70786C6D


def _migration_files() -> list[tuple[str, str]]:
	directory = resources.files("proxyloom_normalizer") / "migrations"
	return sorted(
		(entry.name, entry.read_text(encoding="utf-8")) for entry in directory.iterdir() if entry.name.endswith(".sql")
	)


def apply_migrations(conn: Any) -> list[str]:
	"""Apply pending migrations in order and return the versions applied by this call."""
	applied_now: list[str] = []
	with conn.cursor() as cur:
		# Wait for a concurrent migrator instead of timing out.
		cur.execute("SET statement_timeout = 0")
		cur.execute("SET lock_timeout = 0")
		cur.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_KEY,))
		try:
			cur.execute(
				"CREATE TABLE IF NOT EXISTS schema_migrations "
				"(version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
			)
			cur.execute("SELECT version FROM schema_migrations")
			done = {row[0] for row in cur.fetchall()}
			conn.commit()
			for version, sql in _migration_files():
				if version in done:
					continue
				cur.execute(sql)
				cur.execute("INSERT INTO schema_migrations (version) VALUES (%s)", (version,))
				conn.commit()
				applied_now.append(version)
		except BaseException:
			conn.rollback()
			raise
		finally:
			cur.execute("SELECT pg_advisory_unlock(%s)", (MIGRATION_LOCK_KEY,))
			conn.commit()
	return applied_now


def main() -> None:
	conn = connect(get_settings())
	try:
		applied = apply_migrations(conn)
	finally:
		conn.close()
	print("applied:", ", ".join(applied) if applied else "none (up to date)")


if __name__ == "__main__":
	main()
