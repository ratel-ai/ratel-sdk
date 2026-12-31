import { once } from "node:events";
import type { ServeHandle } from "./serve.js";
import { flushTelemetry, shutdownTelemetry } from "./telemetry.js";

/** The process ends at most this long after SIGTERM: Ratel sends SIGKILL after 5 seconds. */
const END_LIMIT_MS = 4000;

/** Each open server, with the `stopFramework` of its adapter. */
const servers = new Map<ServeHandle, (() => Promise<void>) | undefined>();
let ending = false;

/**
 * @internal End the process on SIGTERM: the server closes, the telemetry goes out, the process
 * exits. As process 1 of a container, Node ignores a SIGTERM with no handler. The function it
 * returns takes the server out.
 */
export function endOnSigterm(server: ServeHandle, stopFramework?: () => Promise<void>): () => void {
  // First in the list: it must see the `once` handlers of the app before they remove themselves.
  if (servers.size === 0) process.prependListener("SIGTERM", end);
  servers.set(server, stopFramework);
  return () => {
    // While the process ends, the handler stays: without it, a second SIGTERM kills the process.
    if (servers.delete(server) && servers.size === 0 && !ending) process.off("SIGTERM", end);
  };
}

async function end(): Promise<void> {
  if (ending) return;
  ending = true;
  const frameworks = new Set([...servers.values()].filter((stop) => stop !== undefined));
  const appHasHandler = process.listenerCount("SIGTERM") > 1 + frameworks.size;
  setTimeout(() => process.exit(), END_LIMIT_MS).unref();
  // A run that is not complete gets no answer, as in the Python `serve`.
  for (const server of servers.keys()) server.close().catch(() => undefined);
  await Promise.all([flushTelemetry(), ...[...frameworks].map((s) => s().catch(() => undefined))]);
  // Nothing tells when the handler of the app is done, so the process waits until it has no work.
  if (appHasHandler) await once(process, "beforeExit");
  await shutdownTelemetry();
  process.exit();
}
