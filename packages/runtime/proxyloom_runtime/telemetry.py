"""OpenTelemetry bootstrap and W3C trace-context helpers."""

import os

from opentelemetry import propagate
from opentelemetry.context import Context
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import MetricReader, PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor


def build_tracer_provider(service_name: str) -> TracerProvider:
	"""Create a provider. Spans are exported over OTLP/HTTP only when the standard OTEL_EXPORTER_OTLP_* env is set."""
	provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
	if os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT") or os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
		provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
	return provider


def build_meter_provider(service_name: str, reader: MetricReader | None = None) -> MeterProvider:
	"""Create a meter provider. Metrics are exported over OTLP/HTTP only when OTEL_EXPORTER_OTLP_ENDPOINT is set.

	`reader` lets a test read the metrics in memory instead.
	"""
	readers: list[MetricReader] = [reader] if reader else []
	if not readers and (
		os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT") or os.environ.get("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT")
	):
		readers.append(PeriodicExportingMetricReader(OTLPMetricExporter()))
	return MeterProvider(resource=Resource.create({"service.name": service_name}), metric_readers=readers)


def context_from_traceparent(traceparent: str | None) -> Context | None:
	"""The remote parent context carried by a CloudEvent `traceparent`.

	None when absent. A malformed value extracts to the current context, so the span starts a new trace.
	"""
	if traceparent is None:
		return None
	return propagate.extract({"traceparent": traceparent})


def current_traceparent() -> str | None:
	"""The W3C traceparent of the current span, or None when there is none."""
	carrier: dict[str, str] = {}
	propagate.inject(carrier)
	return carrier.get("traceparent")
