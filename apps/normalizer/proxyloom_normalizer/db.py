"""Postgres access for the normalizer."""

from typing import Any

import pg8000  # type: ignore[import-untyped]

from proxyloom_normalizer.settings import Settings


def connect(settings: Settings) -> Any:
	if settings.database_url:
		# Fall back to pg8000's keyword parsing for a full URL is not supported;
		# expect component fields when a URL is not provided.
		pass
	return pg8000.connect(
		user=settings.pg_user,
		password=settings.pg_password,
		host=settings.pg_host,
		port=settings.pg_port,
		database=settings.pg_database,
	)


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS provider_versions (
	natural_key TEXT NOT NULL,
	version INTEGER NOT NULL,
	content_hash TEXT NOT NULL,
	provider_json TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (natural_key, version)
);

CREATE TABLE IF NOT EXISTS providers (
	natural_key TEXT PRIMARY KEY,
	ico TEXT NOT NULL,
	place_of_care_id TEXT NOT NULL,
	current_version INTEGER NOT NULL,
	current_content_hash TEXT NOT NULL,
	provider_json TEXT NOT NULL,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
"""


def ensure_schema(conn: Any) -> None:
	with conn.cursor() as cur:
		cur.execute(SCHEMA_SQL)
	conn.commit()
