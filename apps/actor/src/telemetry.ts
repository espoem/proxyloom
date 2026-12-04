import { context, propagation, trace, type Tracer } from '@opentelemetry/api';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

const SERVICE_NAME = 'proxyloom-actor';

export interface ActorTelemetry {
	/** Whether an SDK was started. When false every span is a no-op and no `traceparent` is produced. */
	readonly enabled: boolean;
	readonly tracer: Tracer;
	/** Flushes buffered spans and stops the SDK. Call it before `Actor.exit()`, which ends the process. */
	shutdown(): Promise<void>;
}

export interface TelemetryOptions {
	/** Replaces the OTLP exporter, for tests (an in-memory exporter). Starting the SDK then needs no endpoint. */
	readonly spanProcessors?: SpanProcessor[];
}

/**
 * The OpenTelemetry bootstrap of the Actor (ADR 8). The SDK starts only when `OTEL_EXPORTER_OTLP_ENDPOINT` or
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set, and then exports traces and the rotator's metrics over OTLP with the
 * standard `OTEL_*` variables. Without an endpoint nothing is registered: the tracer is the API's no-op, no span is
 * recorded and the ingest request carries no `traceparent`, so ingest starts a trace of its own.
 */
export function startActorTelemetry(
	env: Readonly<Record<string, string | undefined>> = process.env,
	options: TelemetryOptions = {},
): ActorTelemetry {
	const endpointSet = Boolean(
		env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim() || env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim(),
	);
	if (!endpointSet && options.spanProcessors === undefined) {
		return { enabled: false, tracer: trace.getTracer(SERVICE_NAME), shutdown: async () => undefined };
	}
	const sdk = startNodeSdk({
		resourceAttributes: { [ATTR_SERVICE_NAME]: SERVICE_NAME },
		// The Actor emits no logs through OpenTelemetry.
		logRecordProcessors: [],
		...(options.spanProcessors === undefined ? {} : { spanProcessors: options.spanProcessors, metricReaders: [] }),
	});
	let stopping: Promise<void> | undefined;
	return {
		enabled: true,
		tracer: trace.getTracer(SERVICE_NAME),
		shutdown() {
			stopping ??= sdk.shutdown().finally(() => {
				// Unregister the globals, so a later start (a test, a second run in one process) is not refused.
				trace.disable();
				context.disable();
				propagation.disable();
			});
			return stopping;
		},
	};
}
