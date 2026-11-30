"""Send the provider and medicine upserted events that the outbox holds.

The EventBridge DetailType of every entry is the CloudEvent `type` of its event, which is what consumers match."""

from __future__ import annotations

import json
from typing import Any

from proxyloom_runtime.eventbridge import put_events_checked


def _entry(event_json: Any, event_bus_name: str) -> dict[str, str]:
	detail = event_json if isinstance(event_json, str) else json.dumps(event_json)
	return {
		"Source": "cz.espoem.proxyloom.normalizer",
		"DetailType": json.loads(detail)["type"],
		"Detail": detail,
		"EventBusName": event_bus_name,
	}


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
			entries = [_entry(event_json, event_bus_name) for _id, event_json in rows]
			put_events_checked(events, entries)
			if rows:
				cur.execute("UPDATE outbox SET sent_at = now() WHERE id = ANY(%s)", ([row[0] for row in rows],))
		conn.commit()
	except BaseException:
		conn.rollback()
		raise
	return len(rows)
