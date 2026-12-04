"""The SQS worker: what it deletes, how it stops, and that a failed receive does not end it."""

from __future__ import annotations

import threading
from typing import Any
from unittest.mock import MagicMock

import pytest
from pydantic import ValidationError

from proxyloom_normalizer import handler, worker
from proxyloom_normalizer.settings import Settings


def _message(message_id: str) -> dict[str, str]:
	return {"MessageId": message_id, "ReceiptHandle": f"rh-{message_id}", "Body": "{}"}


def test_poll_deletes_only_the_messages_the_handler_did_not_fail(monkeypatch: pytest.MonkeyPatch) -> None:
	sqs = MagicMock()
	sqs.receive_message.return_value = {"Messages": [_message("a"), _message("b"), _message("c")]}
	seen: dict[str, Any] = {}

	def fake_process(settings: Settings, event: dict[str, Any], events: Any) -> dict[str, Any]:
		seen["ids"] = [record["messageId"] for record in event["Records"]]
		return {"batchItemFailures": [{"itemIdentifier": "b"}]}

	monkeypatch.setattr(handler, "process_event", fake_process)
	assert worker.poll_once(Settings(), "http://q/1", sqs, MagicMock(), 5) == 3
	assert seen["ids"] == ["a", "b", "c"]
	deleted = sqs.delete_message_batch.call_args.kwargs["Entries"]
	assert [entry["ReceiptHandle"] for entry in deleted] == ["rh-a", "rh-c"]
	assert sqs.receive_message.call_args.kwargs["WaitTimeSeconds"] == 5


def test_an_empty_receive_calls_nothing_else(monkeypatch: pytest.MonkeyPatch) -> None:
	sqs = MagicMock()
	sqs.receive_message.return_value = {}
	process = MagicMock()
	monkeypatch.setattr(handler, "process_event", process)
	assert worker.poll_once(Settings(), "http://q/1", sqs, MagicMock(), 0) == 0
	process.assert_not_called()
	sqs.delete_message_batch.assert_not_called()


def test_nothing_is_deleted_when_every_message_failed(monkeypatch: pytest.MonkeyPatch) -> None:
	sqs = MagicMock()
	sqs.receive_message.return_value = {"Messages": [_message("a")]}
	monkeypatch.setattr(handler, "process_event", lambda *_: {"batchItemFailures": [{"itemIdentifier": "a"}]})
	worker.poll_once(Settings(), "http://q/1", sqs, MagicMock(), 0)
	sqs.delete_message_batch.assert_not_called()


def test_run_survives_a_failed_receive_and_stops_on_the_event() -> None:
	class QuickStop(threading.Event):
		def wait(self, timeout: float | None = None) -> bool:
			return super().wait(0)

	stop = QuickStop()
	sqs = MagicMock()
	calls = {"n": 0}

	def receive(**_kwargs: Any) -> dict[str, Any]:
		calls["n"] += 1
		if calls["n"] == 1:
			raise RuntimeError("queue does not exist yet")
		stop.set()
		return {}

	sqs.receive_message.side_effect = receive
	worker.run(Settings(), worker.WorkerSettings(queue_url="http://q/1"), sqs, MagicMock(), stop)
	assert calls["n"] == 2


def test_run_does_nothing_when_already_stopped() -> None:
	stop = threading.Event()
	stop.set()
	sqs = MagicMock()
	worker.run(Settings(), worker.WorkerSettings(queue_url="http://q/1"), sqs, MagicMock(), stop)
	sqs.receive_message.assert_not_called()


@pytest.mark.parametrize("queue_url", ["", "ftp://q", "http://q/1\n", "queue", " http://q"])
def test_the_queue_url_is_validated(queue_url: str) -> None:
	with pytest.raises(ValidationError):
		worker.WorkerSettings(queue_url=queue_url)


@pytest.mark.parametrize("wait", [-1, 21])
def test_the_wait_is_bounded_by_sqs(wait: int) -> None:
	with pytest.raises(ValidationError):
		worker.WorkerSettings(queue_url="http://q/1", worker_wait_seconds=wait)
