"""OpenTelemetry bootstrap and W3C trace-context helpers for the ingest service."""

import os

from opentelemetry import propagate
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

SERVICE_NAME = "proxyloom-ingest"


def build_tracer_provider(service_name: str = SERVICE_NAME) -> TracerProvider:
	"""Create a provider. Spans are exported over OTLP/HTTP only when the standard OTEL_EXPORTER_OTLP_* env is set."""
	provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
	if os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT") or os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
		provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
	return provider


def current_traceparent() -> str | None:
	"""The W3C traceparent of the current span, or None when there is none."""
	carrier: dict[str, str] = {}
	propagate.inject(carrier)
	return carrier.get("traceparent")
