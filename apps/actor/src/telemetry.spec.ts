import { propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startActorTelemetry } from './telemetry.js';

describe('startActorTelemetry', () => {
	afterEach(() => {
		trace.disable();
		propagation.disable();
	});

	it('is a no-op without an OTLP endpoint: no span is recorded and no traceparent exists', async () => {
		const telemetry = startActorTelemetry({});
		expect(telemetry.enabled).toBe(false);
		const span = telemetry.tracer.startSpan('crawl run');
		expect(span.isRecording()).toBe(false);
		const carrier: Record<string, string> = {};
		propagation.inject(trace.setSpan((await import('@opentelemetry/api')).context.active(), span), carrier);
		expect(carrier).toEqual({});
		await telemetry.shutdown();
	});

	it('treats a blank endpoint as unset', () => {
		expect(startActorTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' }).enabled).toBe(false);
	});

	it('records spans and injects a W3C traceparent once a span processor is given', async () => {
		const exporter = new InMemorySpanExporter();
		const telemetry = startActorTelemetry({}, { spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		expect(telemetry.enabled).toBe(true);
		const span = telemetry.tracer.startSpan('crawl run');
		const { context } = await import('@opentelemetry/api');
		const carrier: Record<string, string> = {};
		propagation.inject(trace.setSpan(context.active(), span), carrier);
		span.end();
		expect(carrier['traceparent']).toMatch(
			new RegExp(`^00-${span.spanContext().traceId}-${span.spanContext().spanId}-0[01]$`),
		);
		await vi.waitFor(() => expect(exporter.getFinishedSpans().map((finished) => finished.name)).toEqual(['crawl run']));
		await telemetry.shutdown();
	});

	it('can be started again after a shutdown', async () => {
		const first = startActorTelemetry(
			{},
			{ spanProcessors: [new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() })] },
		);
		await first.shutdown();
		const exporter = new InMemorySpanExporter();
		const second = startActorTelemetry({}, { spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		second.tracer.startSpan('again').end();
		await vi.waitFor(() => expect(exporter.getFinishedSpans()).toHaveLength(1));
		await second.shutdown();
	});
});
