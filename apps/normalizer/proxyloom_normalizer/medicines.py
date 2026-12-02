"""Ordered, content-hashed upsert of EMA medicine records with a transactional outbox.

It follows `upsert.py` step for step: the same ordering guard on (source_event_time, source_event_id), the same
hash no-op, a version row and an outbox event written in one transaction. Only the key and the columns differ.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from proxyloom_contracts.medicine import MedicineRecord, make_medicine_natural_key
from proxyloom_normalizer.events import build_medicine_upserted_event
from proxyloom_normalizer.upsert import Outcome, UpsertResult, compute_content_hash


@dataclass(frozen=True)
class IngestedMedicine:
	"""A medicine record with the ordering key and trace context of the ingest event that carried it."""

	record: MedicineRecord
	event_id: str
	event_time: datetime
	traceparent: str | None


# The WHERE guard makes the write conditional on the incoming ordering key being strictly newer than the stored
# one, so an older or duplicate event updates nothing and RETURNING yields no row.
_UPSERT_SQL = """
INSERT INTO medicines (
	natural_key, product_number, authorisation_status, authorised_on, current_version, current_content_hash,
	medicine_json, acknowledgement, source_event_time, source_event_id
) VALUES (%s, %s, %s::medicine_authorisation_status, %s::date, 1, %s, %s::jsonb, %s::jsonb, %s, %s)
ON CONFLICT (natural_key) DO UPDATE SET
	authorisation_status = EXCLUDED.authorisation_status,
	authorised_on = EXCLUDED.authorised_on,
	current_version = CASE
		WHEN medicines.current_content_hash = EXCLUDED.current_content_hash THEN medicines.current_version
		ELSE medicines.current_version + 1
	END,
	current_content_hash = EXCLUDED.current_content_hash,
	medicine_json = EXCLUDED.medicine_json,
	acknowledgement = EXCLUDED.acknowledgement,
	source_event_time = EXCLUDED.source_event_time,
	source_event_id = EXCLUDED.source_event_id,
	updated_at = now()
WHERE (medicines.source_event_time, medicines.source_event_id)
	< (EXCLUDED.source_event_time, EXCLUDED.source_event_id)
RETURNING current_version
"""


def upsert_medicine(conn: Any, ingested: IngestedMedicine, emit_traceparent: str | None) -> UpsertResult:
	"""Apply one ingest event in a single transaction; the caller owns the connection.

	A changed hash writes the new state, a version row and the outbox event together. Events for one natural key
	are serialized by a transaction-scoped advisory lock.
	"""
	record = ingested.record
	natural_key = make_medicine_natural_key(record.product_number)
	content_hash = compute_content_hash(record)
	medicine_json = json.dumps(record.model_dump(mode="json"))
	acknowledgement_json = json.dumps(record.acknowledgement.model_dump(mode="json"))
	try:
		with conn.cursor() as cur:
			cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (natural_key,))
			cur.execute(
				"SELECT current_version, current_content_hash FROM medicines WHERE natural_key = %s",
				(natural_key,),
			)
			previous = cur.fetchone()
			cur.execute(
				_UPSERT_SQL,
				(
					natural_key,
					record.product_number,
					record.authorisation_status,
					record.authorised_on,
					content_hash,
					medicine_json,
					acknowledgement_json,
					ingested.event_time,
					ingested.event_id,
				),
			)
			written = cur.fetchone()
			if written is None:
				# The upsert skips only an existing row that is newer, so a skipped write has a previous row.
				if previous is None:
					raise RuntimeError("medicine upsert wrote nothing and found no existing row")
				outcome = Outcome.UNCHANGED if previous[1] == content_hash else Outcome.STALE
				result = UpsertResult(natural_key, int(previous[0]), content_hash, outcome)
			elif previous is not None and previous[1] == content_hash:
				result = UpsertResult(natural_key, int(written[0]), content_hash, Outcome.UNCHANGED)
			else:
				version = int(written[0])
				cur.execute(
					"INSERT INTO medicine_versions (natural_key, version, content_hash, authorisation_status, "
					"medicine_json, acknowledgement, source_event_time, source_event_id) "
					"VALUES (%s, %s, %s, %s::medicine_authorisation_status, %s::jsonb, %s::jsonb, %s, %s)",
					(
						natural_key,
						version,
						content_hash,
						record.authorisation_status,
						medicine_json,
						acknowledgement_json,
						ingested.event_time,
						ingested.event_id,
					),
				)
				event = build_medicine_upserted_event(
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
