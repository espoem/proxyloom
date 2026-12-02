"""Ordered, content-hashed upsert of provider records with a transactional outbox."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from typing import Any

from pydantic import BaseModel

from proxyloom_contracts.provider import ProviderRecord
from proxyloom_contracts.types import make_provider_natural_key
from proxyloom_normalizer.events import build_upserted_event


class Outcome(StrEnum):
	CHANGED = "changed"  # new content: a version row and an outbox event were written
	UNCHANGED = "unchanged"  # same content hash: only the ordering key advanced
	STALE = "stale"  # an event that is not newer than the stored state (older, or a redelivery): no-op


@dataclass(frozen=True)
class IngestedRecord:
	"""A provider record with the ordering key and trace context of the ingest event that carried it."""

	record: ProviderRecord
	event_id: str
	event_time: datetime
	traceparent: str | None


@dataclass(frozen=True)
class UpsertResult:
	natural_key: str
	version: int
	content_hash: str
	outcome: Outcome


def compute_content_hash(record: BaseModel) -> str:
	canonical = json.dumps(record.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
	return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# The WHERE guard makes the write conditional on the incoming ordering key being strictly newer than the stored
# one, so an older or duplicate event updates nothing and RETURNING yields no row.
_UPSERT_SQL = """
INSERT INTO providers (
	natural_key, ico, place_of_care_id, current_version, current_content_hash,
	provider_json, source_event_time, source_event_id
) VALUES (%s, %s, %s, 1, %s, %s::jsonb, %s, %s)
ON CONFLICT (natural_key) DO UPDATE SET
	current_version = CASE
		WHEN providers.current_content_hash = EXCLUDED.current_content_hash THEN providers.current_version
		ELSE providers.current_version + 1
	END,
	current_content_hash = EXCLUDED.current_content_hash,
	provider_json = EXCLUDED.provider_json,
	source_event_time = EXCLUDED.source_event_time,
	source_event_id = EXCLUDED.source_event_id,
	updated_at = now()
WHERE (providers.source_event_time, providers.source_event_id)
	< (EXCLUDED.source_event_time, EXCLUDED.source_event_id)
RETURNING current_version
"""


def upsert_provider(conn: Any, ingested: IngestedRecord, emit_traceparent: str | None) -> UpsertResult:
	"""Apply one ingest event in a single transaction; the caller owns the connection.

	A changed hash writes the new state, a version row and the outbox event together. Events for one natural key
	are serialized by a transaction-scoped advisory lock.
	"""
	record = ingested.record
	natural_key = make_provider_natural_key(record.ico, record.place_of_care_id)
	content_hash = compute_content_hash(record)
	provider_json = json.dumps(record.model_dump(mode="json"))
	try:
		with conn.cursor() as cur:
			cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (natural_key,))
			cur.execute(
				"SELECT current_version, current_content_hash FROM providers WHERE natural_key = %s",
				(natural_key,),
			)
			previous = cur.fetchone()
			cur.execute(
				_UPSERT_SQL,
				(
					natural_key,
					record.ico,
					record.place_of_care_id,
					content_hash,
					provider_json,
					ingested.event_time,
					ingested.event_id,
				),
			)
			written = cur.fetchone()
			if written is None:
				outcome = Outcome.UNCHANGED if previous and previous[1] == content_hash else Outcome.STALE
				version = int(previous[0])
				result = UpsertResult(natural_key, version, content_hash, outcome)
			elif previous is not None and previous[1] == content_hash:
				result = UpsertResult(natural_key, int(written[0]), content_hash, Outcome.UNCHANGED)
			else:
				version = int(written[0])
				cur.execute(
					"INSERT INTO provider_versions "
					"(natural_key, version, content_hash, provider_json, source_event_time, source_event_id) "
					"VALUES (%s, %s, %s, %s::jsonb, %s, %s)",
					(natural_key, version, content_hash, provider_json, ingested.event_time, ingested.event_id),
				)
				event = build_upserted_event(
					event_id=f"{natural_key}:{version}",
					natural_key=natural_key,
					version=version,
					content_hash=content_hash,
					record=record,
					observed_at=ingested.event_time,
					traceparent=emit_traceparent,
				)
				cur.execute(
					"INSERT INTO outbox (natural_key, version, event_id, event_json) VALUES (%s, %s, %s, %s::jsonb)",
					(natural_key, version, event.id, event.model_dump_json(exclude_none=True)),
				)
				result = UpsertResult(natural_key, version, content_hash, Outcome.CHANGED)
		conn.commit()
	except BaseException:
		conn.rollback()
		raise
	return result
