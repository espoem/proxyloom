"""EventBridge PutEvents with the 10-entry limit and failed-entry check."""

from typing import Any

# EventBridge PutEvents accepts at most 10 entries per call.
PUT_EVENTS_MAX_ENTRIES = 10


class PutEventsError(RuntimeError):
	"""EventBridge reported failed entries."""


def put_events_checked(client: Any, entries: list[dict[str, Any]]) -> None:
	"""PutEvents in chunks of 10 and raise when any entry failed (the API reports that without raising)."""
	for start in range(0, len(entries), PUT_EVENTS_MAX_ENTRIES):
		response = client.put_events(Entries=entries[start : start + PUT_EVENTS_MAX_ENTRIES])
		if response.get("FailedEntryCount", 0):
			raise PutEventsError("EventBridge rejected entries")
