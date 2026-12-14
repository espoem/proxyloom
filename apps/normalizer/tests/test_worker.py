"""The SQS worker: what it deletes, how it stops, and that a failed receive does not end it."""

from __future__ import annotations

import os
import signal
import socket
import threading
import time
from typing import Any
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ConnectTimeoutError, ReadTimeoutError  # type: ignore[import-untyped]
from pydantic import ValidationError

from proxyloom_normalizer import handler, worker
from proxyloom_normalizer.settings import Settings
from proxyloom_runtime.telemetry import build_tracer_provider


def _sqs(**responses: Any) -> MagicMock:
	"""A client mock whose delete answers like SQS (an empty Failed list), not with a MagicMock."""
	sqs = MagicMock()
	sqs.delete_message_batch.return_value = {}
	sqs.configure_mock(**responses)
	return sqs


def _message(message_id: str) -> dict[str, str]:
	return {"MessageId": message_id, "ReceiptHandle": f"rh-{message_id}", "Body": "{}"}


def test_poll_deletes_only_the_messages_the_handler_did_not_fail(monkeypatch: pytest.MonkeyPatch) -> None:
	sqs = _sqs()
	sqs.receive_message.return_value = {"Messages": [_message("a"), _message("b"), _message("c")]}
	seen: dict[str, Any] = {}

	def fake_process(settings: Settings, event: dict[str, Any], events: Any, should_stop: Any = None) -> dict[str, Any]:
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


def test_a_failed_delete_is_logged_and_counted(monkeypatch: pytest.MonkeyPatch) -> None:
	from opentelemetry.sdk.metrics.export import InMemoryMetricReader

	from proxyloom_runtime.telemetry import build_meter_provider

	reader = InMemoryMetricReader()
	provider = build_meter_provider("test", reader)
	counter = provider.get_meter("test").create_counter("proxyloom.worker.delete_failures")
	sqs = MagicMock()
	sqs.receive_message.return_value = {"Messages": [_message("a"), _message("b")]}
	sqs.delete_message_batch.return_value = {"Failed": [{"Id": "1", "Code": "InternalError"}]}
	monkeypatch.setattr(handler, "process_event", lambda *_: {"batchItemFailures": []})
	assert worker.poll_once(Settings(), "http://q/1", sqs, MagicMock(), 0, counter) == 2
	metrics = reader.get_metrics_data()
	assert metrics is not None
	points = [
		point.value  # type: ignore[union-attr]
		for resource in metrics.resource_metrics
		for scope in resource.scope_metrics
		for metric in scope.metrics
		for point in metric.data.data_points
	]
	assert points == [1]


@pytest.fixture
def black_hole() -> Any:
	"""An address that accepts connections and never answers, like a dropped NetworkPolicy flow or a hung emulator."""
	listener = socket.socket()
	listener.bind(("127.0.0.1", 0))
	listener.listen(16)
	yield f"http://127.0.0.1:{listener.getsockname()[1]}"
	listener.close()


def test_production_timeouts_are_pinned() -> None:
	"""The production defaults the sped-up black-hole tests below rely on: the real clients stay bounded."""
	worker_settings = worker.WorkerSettings(queue_url="http://q/1")
	config = worker_settings.client_config()
	assert handler.EVENTS_READ_TIMEOUT_SECONDS == 5
	assert worker_settings.worker_wait_seconds == 5
	assert config.read_timeout == 7
	assert config.connect_timeout == 2
	assert config.retries["total_max_attempts"] == 1


def test_the_events_client_is_bounded(black_hole: str, monkeypatch: pytest.MonkeyPatch) -> None:
	"""The production EventBridge client gives control back; botocore's defaults would hold it for minutes."""
	monkeypatch.setenv("AWS_ACCESS_KEY_ID", "test")
	monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test")
	monkeypatch.setattr(handler, "EVENTS_READ_TIMEOUT_SECONDS", 0.2)
	handler._events_client_for.cache_clear()
	client = handler._events_client(Settings(aws_endpoint_url=black_hole, aws_region="eu-north-1"))
	started = time.monotonic()
	with pytest.raises((ReadTimeoutError, ConnectTimeoutError)):
		client.put_events(Entries=[{"Source": "s", "DetailType": "d", "Detail": "{}", "EventBusName": "default"}])
	assert time.monotonic() - started < 0.5


def test_a_batch_stops_starting_records_once_the_worker_is_stopping(monkeypatch: pytest.MonkeyPatch) -> None:
	started: list[str] = []

	def parse(body: str) -> Any:
		started.append(body)
		raise ValueError("stop the test before any database work")

	monkeypatch.setattr(handler, "parse_message", parse)
	stop = {"now": False}

	def should_stop() -> bool:
		flag = stop["now"]
		stop["now"] = True  # the first record starts; the signal arrives while it runs
		return flag

	event = {"Records": [{"messageId": str(index), "body": str(index)} for index in range(3)]}
	result = handler.process_event(Settings(), event, MagicMock(), should_stop)
	assert started == ["0"]
	assert [item["itemIdentifier"] for item in result["batchItemFailures"]] == ["0", "1", "2"]


def test_a_real_sigterm_stops_the_production_worker_with_a_stalled_endpoint(
	black_hole: str, monkeypatch: pytest.MonkeyPatch
) -> None:
	"""`worker.main()` and a real SIGTERM while the receive is stalled on a black-holed endpoint.

	The production timeouts are pinned by `test_production_timeouts_are_pinned`; here they are capped (a 0 s
	long poll and a 0.3 s read timeout) so the same real socket stall and real SIGTERM exit take <0.5 s.
	"""
	monkeypatch.setenv("QUEUE_URL", f"{black_hole}/000000000000/q")
	monkeypatch.setenv("WORKER_WAIT_SECONDS", "0")
	monkeypatch.setenv("AWS_ENDPOINT_URL", black_hole)
	monkeypatch.setenv("AWS_REGION", "eu-north-1")
	monkeypatch.setenv("AWS_ACCESS_KEY_ID", "test")
	monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "test")
	real_bounded_config = handler.bounded_config

	def capped_bounded_config(read_timeout_seconds: float) -> Any:
		return real_bounded_config(min(read_timeout_seconds, 0.3))

	monkeypatch.setattr(handler, "bounded_config", capped_bounded_config)
	monkeypatch.setattr(handler, "tracer_provider", build_tracer_provider("worker-test"))
	monkeypatch.setattr(worker, "get_settings", lambda: Settings(aws_endpoint_url=black_hole, aws_region="eu-north-1"))
	real_poll_once = worker.poll_once

	def poll_once_with_sigterm(*args: Any, **kwargs: Any) -> int:
		# Fire 0.05 s after the receive is actually stalled, not after `main()` starts: start-up may take longer
		# than that, and a signal before the poll would stop the worker without ever stalling.
		threading.Timer(0.05, os.kill, args=(os.getpid(), signal.SIGTERM)).start()
		return real_poll_once(*args, **kwargs)

	monkeypatch.setattr(worker, "poll_once", poll_once_with_sigterm)
	previous = {name: signal.getsignal(name) for name in (signal.SIGTERM, signal.SIGINT)}
	started = time.monotonic()
	try:
		worker.main()
	finally:
		for name, old in previous.items():
			signal.signal(name, old)
	# The receive is stalled for at most the capped read timeout (0.3 s) after the signal.
	assert time.monotonic() - started < 0.5
