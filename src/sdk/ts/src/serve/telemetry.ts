import { logs } from "@opentelemetry/api-logs";

/** Flush the global OpenTelemetry providers, when they can: a run's spans and events go out. */
export async function flushTelemetry(): Promise<void> {
  await callEach("forceFlush", [logs.getLoggerProvider(), globalProvider("trace")]);
}

/**
 * @internal Shut the global OpenTelemetry providers down. Unlike a flush, it also waits for the
 * exports that already started.
 */
export async function shutdownTelemetry(): Promise<void> {
  await callEach("shutdown", [
    logs.getLoggerProvider(),
    globalProvider("trace"),
    globalProvider("metrics"),
  ]);
}

// The provider that the app registered, with any 1.x of `@opentelemetry/api`: each copy registers
// in this global, but the copy of the SDK refuses a provider of a copy older than itself.
function globalProvider(signal: "trace" | "metrics"): unknown {
  const api = (globalThis as Record<symbol, unknown>)[Symbol.for("opentelemetry.js.api.1")];
  return (api as Partial<Record<typeof signal, unknown>> | undefined)?.[signal];
}

// Telemetry never fails a run, nor the end of the process: a provider that throws, rejects or
// returns nothing does not stop the others.
async function callEach(method: "forceFlush" | "shutdown", providers: unknown[]): Promise<void> {
  await Promise.all(
    providers.map(async (provider) => {
      try {
        const target =
          (provider as { getDelegate?: () => unknown } | undefined)?.getDelegate?.() ?? provider;
        await (target as Partial<Record<typeof method, () => unknown>> | undefined)?.[method]?.();
      } catch {}
    }),
  );
}
