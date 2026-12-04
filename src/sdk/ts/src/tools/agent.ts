import { context, propagation, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import type { RunRequest } from "../serve/contract.js";
import type { ToolFake } from "../serve/fakes.js";
import { activeRun, useRunFakes } from "../serve/scope.js";
import { type RunFn, type ServeHandle, type ServeOptions, serve } from "../serve/serve.js";
import { ToolCallError } from "../serve/tool.js";
import { sendToolCatalogs } from "./catalog.js";

/** One message of the standard input of an agent. */
export interface AgentMessage {
  /** Who wrote it. */
  role: "system" | "user" | "assistant" | "tool";
  /** Its content: text, or the framework's content parts. */
  content: unknown;
}

/** What an adapter's `serve` gets for each run: see {@link agentRun}. */
export interface AgentCall {
  /** The run's input as messages: `{ messages }`, `{ message }` or a string. */
  messages: AgentMessage[];
  /** The run's input as it came. */
  input: unknown;
  /** The values of the parameters that `ratel.yaml` declares. */
  params: RunRequest["params"];
  /** The id of the run. */
  runId: string;
  /** The W3C trace context of the run, when Ratel sends one: the framework's call carries it. */
  traceparent?: string;
}

/** Options of {@link agentRun} and {@link serveAgent}. */
export interface AgentRunOptions {
  /** The fakes of the eval entry, from `fake(tool, fn)`: each run gets them. */
  fakes?: readonly ToolFake[];
}

/**
 * The run function of the core `serve()` for an agent, for adapter authors. For each run it
 * gives the run its fakes, turns the standard input into messages, calls `run` with them inside the
 * run's trace context (the `traceparent` that Ratel sends, read by the global OpenTelemetry
 * propagator), and flushes telemetry. The output is what `run` returns; tool calls go in the run response through
 * the wrapped tools, and usage through `recordUsage()`.
 */
export function agentRun(
  run: (call: AgentCall) => unknown | Promise<unknown>,
  options: AgentRunOptions = {},
): RunFn {
  const fakes = options.fakes ?? [];
  return async ({ input, params, runId, traceparent }) => {
    useRunFakes(fakes);
    const call: AgentCall = { messages: messagesOf(input), input, params, runId };
    if (traceparent) call.traceparent = traceparent;
    const parent = traceparent
      ? propagation.extract(context.active(), { traceparent })
      : context.active();
    try {
      // The tools wrapped before the run are the agent's too: the run response lists them.
      sendToolCatalogs();
      const output = await context.with(parent, () => run(call));
      refuseUnshownDescriptions();
      return output;
    } finally {
      await flushTelemetry();
    }
  };
}

/** Serve an agent on the run contract: the core `serve()` over {@link agentRun}. */
export function serveAgent(
  run: (call: AgentCall) => unknown | Promise<unknown>,
  options: AgentRunOptions & ServeOptions = {},
): Promise<ServeHandle> {
  const { fakes, ...serveOptions } = options;
  return serve(agentRun(run, { fakes }), serveOptions);
}

// A description the run sets for one of the agent's tools that the model did not see (the tool
// was wrapped before the run, and no wrapper of this run set it) fails the run: a Fix arm would
// measure the baseline.
function refuseUnshownDescriptions(): void {
  const run = activeRun();
  if (!run) return;
  for (const [name, setting] of Object.entries(run.tools)) {
    const wanted = setting.description;
    if (typeof wanted !== "string" || !run.declared.has(name)) continue;
    const shown = run.shown.get(name) ?? run.declared.get(name)?.description;
    if (shown !== wanted) {
      throw new ToolCallError(
        "override_unsupported",
        `The run sets a description for the tool ${name}, and the model did not see it: the tool was wrapped before the run. Wrap the tools inside the run, or use an adapter whose serve() wraps them.`,
      );
    }
  }
}

const ROLES = new Set(["system", "user", "assistant", "tool"]);

/**
 * The standard input of an agent as messages: `{ messages: [{ role, content }] }`,
 * `{ message }` (one user message) or a string (one user message). Anything else fails with the
 * code `invalid_input`.
 */
export function messagesOf(input: unknown): AgentMessage[] {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (input !== null && typeof input === "object") {
    const { messages, message } = input as { messages?: unknown; message?: unknown };
    if (Array.isArray(messages)) {
      return messages.map((item, index) => {
        const { role, content } = (item ?? {}) as { role?: unknown; content?: unknown };
        if (typeof role !== "string" || !ROLES.has(role) || content === undefined) {
          throw new ToolCallError(
            "invalid_input",
            `The input's messages[${index}] needs a role (system, user, assistant, tool) and content.`,
          );
        }
        return { role: role as AgentMessage["role"], content };
      });
    }
    if (message !== undefined) return [{ role: "user", content: message }];
  }
  throw new ToolCallError(
    "invalid_input",
    "The input must be { messages: [{ role, content }] }, { message } or a string.",
  );
}

/** Flush the global OpenTelemetry providers, when they can: a run's spans and events go out. */
export async function flushTelemetry(): Promise<void> {
  const providers: unknown[] = [logs.getLoggerProvider(), trace.getTracerProvider()];
  await Promise.all(
    providers.map(async (provider) => {
      const target =
        (provider as { getDelegate?: () => unknown }).getDelegate?.() ?? (provider as unknown);
      const flush = (target as { forceFlush?: () => Promise<void> } | undefined)?.forceFlush;
      if (typeof flush === "function") await flush.call(target).catch(() => undefined);
    }),
  );
}
