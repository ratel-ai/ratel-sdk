import { once } from "node:events";
import { type Framework, settled } from "./framework.js";
import type { ServeHandle } from "./serve.js";
import { flushTelemetry, shutdownTelemetry } from "./telemetry.js";

/** The process ends at most this long after SIGTERM: Ratel sends SIGKILL after 5 seconds. */
const END_LIMIT_MS = 4000;
/** The wait for the work that a run left, such as a write after the answer. */
const OPEN_WORK_MS = 1000;

/** Each open server, with the framework of its adapter. */
const servers = new Map<ServeHandle, Framework>();
let ending = false;

/**
 * @internal End the process on SIGTERM: the server closes, the telemetry goes out, the process
 * exits. As process 1 of a container, Node ignores a SIGTERM with no handler. The function it
 * returns takes the server out.
 */
export function endOnSigterm(server: ServeHandle, framework: Framework = {}): () => void {
  // First in the list: it must see the `once` handlers of the app before they remove themselves.
  if (servers.size === 0) process.prependListener("SIGTERM", end);
  servers.set(server, framework);
  return () => {
    // While the process ends, the handler stays: without it, a second SIGTERM kills the process.
    if (servers.delete(server) && servers.size === 0 && !ending) process.off("SIGTERM", end);
  };
}

async function end(): Promise<void> {
  if (ending) return;
  ending = true;
  setTimeout(() => process.exit(), END_LIMIT_MS).unref();
  const frameworks = [...servers.values(), openAiAgents()];
  const known = 1 + frameworks.filter((framework) => framework?.stopped).length;
  const appHasHandler = process.listenerCount("SIGTERM") > known;
  // The event loop is empty: no run, no export and no handler of the app has work left. Nothing
  // else tells when a handler of the app is done, so only its absence limits this wait.
  const noWork = [once(process, "beforeExit")];
  if (!appHasHandler) noWork.push(timeout(OPEN_WORK_MS));
  // A run that is not complete gets no answer, as in the Python `serve`.
  for (const server of servers.keys()) server.close().catch(() => undefined);
  await Promise.all([
    flushTelemetry(),
    ...frameworks.flatMap((framework) => [settled(framework?.stopped), settled(framework?.flush)]),
  ]);
  await Promise.race(noWork);
  await shutdownTelemetry();
  process.exit();
}

// The OpenAI Agents SDK has a SIGTERM handler that sends its traces, then exits only when it is the
// only handler. It is there with and without the adapter.
function openAiAgents(): Framework | undefined {
  const symbol = Symbol.for("openai.agents.core.traceProvider");
  const provider = (globalThis as Record<symbol, unknown>)[symbol];
  const { shutdown } = (provider ?? {}) as { shutdown?: () => Promise<void> };
  return shutdown && { stopped: () => shutdown.call(provider) };
}

function timeout(ms: number): Promise<never[]> {
  return new Promise((resolve) => setTimeout(resolve, ms, []).unref());
}
