import { AsyncLocalStorage } from "node:async_hooks";
import type { RunRequest, ToolCallRecord, Usage } from "./contract.js";
import { fixtureReader, toJson } from "./tool-args.js";

/** What the code of a run can read about it: see {@link currentRun}. */
export interface RunInfo {
  /** The id of the run. */
  runId: string;
  /** The W3C trace context of the run, when Ratel sends one. */
  traceparent?: string;
}

/** @internal The state of one run, carried through its async work. */
export interface RunScope {
  readonly info: RunInfo;
  readonly tools: RunRequest["tools"];
  readonly nextFixture: ReturnType<typeof fixtureReader>;
  readonly toolCalls: ToolCallRecord[];
  usage?: Usage;
}

const storage = new AsyncLocalStorage<RunScope>();

/** The run that the caller is inside, or `undefined` outside a run of {@link serve}. */
export function currentRun(): RunInfo | undefined {
  const info = storage.getStore()?.info;
  return info ? { ...info } : undefined;
}

/**
 * Add model usage to the current run. The response sums each call. Outside a run it does nothing.
 */
export function recordUsage(usage: Usage): void {
  const scope = storage.getStore();
  if (!scope) return;
  const sum = { ...scope.usage };
  for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value)) sum[key] = (sum[key] ?? 0) + value;
  }
  scope.usage = sum;
}

/**
 * Add one tool call to the response of the current run. For an adapter whose tools run outside
 * this process (another server, another framework runtime), so {@link tool} never sees them. The
 * record says which mode answered the call: give the mode that really did. Outside a run it does
 * nothing.
 */
export function recordToolCall(call: ToolCallRecord): void {
  const scope = storage.getStore();
  if (!scope) return;
  const record: ToolCallRecord = {
    name: call.name,
    args: toJson(call.args ?? {}) as Record<string, unknown>,
    mode: call.mode,
  };
  if (call.error) record.error = { code: call.error.code, message: call.error.message };
  else record.result = toJson(call.result);
  scope.toolCalls.push(record);
}

/** @internal */
export function activeRun(): RunScope | undefined {
  return storage.getStore();
}

/** @internal Run `fn` inside the scope of one run request. */
export function runInScope<T>(request: RunRequest, fn: () => T): { scope: RunScope; result: T } {
  const info: RunInfo = request.traceparent
    ? { runId: request.runId, traceparent: request.traceparent }
    : { runId: request.runId };
  const scope: RunScope = {
    info,
    tools: request.tools,
    nextFixture: fixtureReader(request.fixtures),
    toolCalls: [],
  };
  return { scope, result: storage.run(scope, fn) };
}
