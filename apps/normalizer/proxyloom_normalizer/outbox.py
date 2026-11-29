"""Send the provider.upserted events that the outbox holds."""

from __future__ import annotations

import json
from typing import Any

# EventBridge PutEvents accepts at most 10 entries per call.
PUT_EVENTS_MAX_ENTRIES = 10


def drain_outbox(conn: Any, natural_key: str, events: Any, event_bus_name: str) -> int:
	"""Emit every unsent event of one natural key, then mark it sent in the same transaction.

	A failed PutEvents rolls back, leaves the rows unsent and raises, so the message is retried and the event
	goes out on redelivery. A crash between a successful PutEvents and the commit re-sends the same event id
	(at-least-once delivery; consumers deduplicate by event id).
	"""
	try:
		with conn.cursor() as cur:
			cur.execute(
				"SELECT id, event_json FROM outbox "
				"WHERE natural_key = %s AND sent_at IS NULL ORDER BY version FOR UPDATE",
				(natural_key,),
			)
			rows = cur.fetchall()
			entries = [
				{
					"Source": "cz.espoem.proxyloom.normalizer",
					"DetailType": "provider.upserted",
					"Detail": event_json if isinstance(event_json, str) else json.dumps(event_json),
					"EventBusName": event_bus_name,
				}
				for _id, event_json in rows
			]
			for start in range(0, len(entries), PUT_EVENTS_MAX_ENTRIES):
				response = events.put_events(Entries=entries[start : start + PUT_EVENTS_MAX_ENTRIES])
				if response.get("FailedEntryCount", 0):
					raise RuntimeError("EventBridge rejected entries")
			if rows:
				cur.execute("UPDATE outbox SET sent_at = now() WHERE id = ANY(%s)", ([row[0] for row in rows],))
		conn.commit()
	except BaseException:
		conn.rollback()
		raise
	return len(rows)
