/** @internal What an adapter tells `serve` about its framework. */
export interface Framework {
  /**
   * Sends the telemetry that the framework keeps outside the global OpenTelemetry providers. It
   * runs after each run, and again when the process ends.
   */
  flush?: () => Promise<unknown>;
  /** The adapter has one SIGTERM handler of its own: resolves when that handler is done. */
  stopped?: () => Promise<unknown>;
}

/** An exporter that does not answer holds the answer of a run at most this long. */
const FLUSH_LIMIT_MS = 2000;

/** @internal Flush the framework after a run. The end of the process tries again. */
export async function flushFramework(framework: Framework | undefined): Promise<void> {
  if (!framework?.flush) return;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, FLUSH_LIMIT_MS);
  });
  await Promise.race([settled(framework.flush), limit]);
  clearTimeout(timer);
}

/** @internal Wait for a function of a framework, which never fails a run nor the end. */
export async function settled(call: (() => unknown) | undefined): Promise<void> {
  try {
    await call?.();
  } catch {}
}
