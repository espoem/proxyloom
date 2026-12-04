"""SQS poll loop that runs the normalizer outside Lambda (kind, compose, a laptop).

It does what the Lambda event source mapping does: receive a batch, call `process_event`, and delete only the
messages the handler did not report as failed. Failed messages return after the visibility timeout and, after
`maxReceiveCount` receives, go to the dead-letter queue. SIGTERM and SIGINT finish the batch in hand, flush the spans
and exit 0.
"""

from __future__ import annotations

import signal
import threading
from collections.abc import Callable
from typing import Any

import boto3  # type: ignore[import-untyped]
import structlog
from botocore.config import Config  # type: ignore[import-untyped]
from opentelemetry.metrics import Meter
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from proxyloom_normalizer import handler
from proxyloom_normalizer.settings import Settings, get_settings
from proxyloom_runtime.telemetry import build_meter_provider

logger = structlog.get_logger("proxyloom.normalizer.worker")

SQS_MAX_BATCH = 10


class WorkerSettings(BaseSettings):
	model_config = SettingsConfigDict(env_prefix="", case_sensitive=False)

	queue_url: str = Field(min_length=1, pattern=r"^https?://\S+$", description="SQS queue the ingest rule feeds.")
	# Short, so a SIGTERM waits at most this long for an empty receive to return.
	worker_wait_seconds: int = Field(default=5, ge=0, le=20)

	def client_config(self) -> Config:
		"""Bounded calls: a black-holed endpoint must not hold the loop past the SIGTERM grace period."""
		return handler.bounded_config(self.worker_wait_seconds + 2)


def poll_once(
	settings: Settings,
	queue_url: str,
	sqs: Any,
	events: Any,
	wait_seconds: int,
	delete_failures: Any = None,
	should_stop: Callable[[], bool] | None = None,
) -> int:
	"""Receive one batch, process it and delete the successes. Returns the number of messages received.

	A message whose delete failed comes back after the visibility timeout and is processed again (the upsert is
	idempotent), so the failure is logged and counted, not raised.
	"""
	received = sqs.receive_message(
		QueueUrl=queue_url, MaxNumberOfMessages=SQS_MAX_BATCH, WaitTimeSeconds=wait_seconds
	).get("Messages", [])
	if not received:
		return 0
	by_id = {message["MessageId"]: message for message in received}
	event = {"Records": [{"messageId": message["MessageId"], "body": message["Body"]} for message in received]}
	result = handler.process_event(settings, event, events, should_stop)
	failed = {item["itemIdentifier"] for item in result["batchItemFailures"]}
	done = [
		{"Id": str(index), "ReceiptHandle": message["ReceiptHandle"]}
		for index, (message_id, message) in enumerate(by_id.items())
		if message_id not in failed
	]
	if done:
		response = sqs.delete_message_batch(QueueUrl=queue_url, Entries=done)
		failed_deletes = response.get("Failed", [])
		if failed_deletes:
			logger.error(
				"worker_delete_failed",
				count=len(failed_deletes),
				codes=sorted({f.get("Code", "?") for f in failed_deletes}),
			)
			if delete_failures is not None:
				delete_failures.add(len(failed_deletes))
	return len(received)


def run(
	settings: Settings,
	worker: WorkerSettings,
	sqs: Any,
	events: Any,
	stop: threading.Event,
	meter: Meter | None = None,
) -> None:
	"""Poll until `stop` is set. The batch in hand always finishes."""
	delete_failures = (
		meter.create_counter("proxyloom.worker.delete_failures", description="SQS messages whose delete failed")
		if meter
		else None
	)
	while not stop.is_set():
		try:
			poll_once(settings, worker.queue_url, sqs, events, worker.worker_wait_seconds, delete_failures, stop.is_set)
		except Exception as exc:
			# A failed receive (the queue is not there yet, a network blip) must not kill the worker.
			logger.exception("worker_poll_failed", error_type=type(exc).__name__)
			stop.wait(2.0)


def main() -> None:
	# Handlers first: a SIGTERM during start-up (or a stalled call) must still end the process.
	stop = threading.Event()
	for name in (signal.SIGTERM, signal.SIGINT):
		signal.signal(name, lambda _signum, _frame: stop.set())
	settings = get_settings()
	worker = WorkerSettings()
	kwargs: dict[str, Any] = {"region_name": settings.aws_region, "config": worker.client_config()}
	if settings.aws_endpoint_url:
		kwargs["endpoint_url"] = settings.aws_endpoint_url
	sqs = boto3.client("sqs", **kwargs)
	meter_provider = build_meter_provider("proxyloom-normalizer")
	logger.info("worker_started")
	try:
		run(
			settings,
			worker,
			sqs,
			handler._events_client(settings),
			stop,
			meter_provider.get_meter("proxyloom.normalizer"),
		)
	finally:
		# process_event flushes after each batch; this also covers a stop before any batch.
		handler.tracer_provider.shutdown()
		meter_provider.shutdown()
	logger.info("worker_stopped")


if __name__ == "__main__":
	main()
