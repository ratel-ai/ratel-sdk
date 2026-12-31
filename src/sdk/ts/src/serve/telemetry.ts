import { trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";

/** Flush the global OpenTelemetry providers, when they can: a run's spans and events go out. */
export function flushTelemetry(): Promise<void> {
  return callProviders("forceFlush");
}

/**
 * @internal Shut the global OpenTelemetry providers down. Unlike a flush, it also waits for the
 * exports that already started.
 */
export function shutdownTelemetry(): Promise<void> {
  return callProviders("shutdown");
}

// The SDK registers no provider of its own: the global one is the agent's, also when it sends to
// Ratel through `@ratel-ai/sdk/otel`.
async function callProviders(method: "forceFlush" | "shutdown"): Promise<void> {
  const providers: unknown[] = [logs.getLoggerProvider(), trace.getTracerProvider()];
  await Promise.all(
    providers.map(async (provider) => {
      const target =
        (provider as { getDelegate?: () => unknown }).getDelegate?.() ?? (provider as unknown);
      const call = (target as Partial<Record<typeof method, () => Promise<void>>> | undefined)?.[
        method
      ];
      // Telemetry never fails a run, nor the end of the process.
      if (typeof call === "function") await call.call(target).catch(() => undefined);
    }),
  );
}
