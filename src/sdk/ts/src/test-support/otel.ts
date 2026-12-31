/** Test-only: a global tracer provider whose batches leave only when something sends them. */
import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

/** A provider that sends to `$TRACES_URL`, after `$TRACES_DELAY_MS` (default: a minute). */
export function tracerProvider(): BasicTracerProvider {
  const exporter = new OTLPTraceExporter({ url: process.env.TRACES_URL });
  const scheduledDelayMillis = Number(process.env.TRACES_DELAY_MS ?? 60_000);
  return new BasicTracerProvider({
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis })],
  });
}

const provider = tracerProvider();
const scenario = process.env.SCENARIO ?? "";
if (scenario.includes("old-api")) {
  // What another copy of `@opentelemetry/api`, 1.8, registers: the copy of the SDK refuses it.
  (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")] = {
    version: "1.8.0",
    trace: { getDelegate: () => provider },
  };
} else if (!scenario.includes("private-provider")) {
  trace.setGlobalTracerProvider(provider);
}

/** The tracer of the provider, also when it is not global. */
export const tracer = provider.getTracer("agent");
/** Sends the spans of the provider. */
export const flush = () => provider.forceFlush();
