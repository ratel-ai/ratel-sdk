import { AsyncLocalStorage } from "node:async_hooks";
import type { DeclaredToolDefinition, RunRequest, ToolCallRecord, Usage } from "./contract.js";
import { FakeTable, type ToolFake } from "./fakes.js";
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
  /** The tools declared in this run, by name: the run response lists them. */
  readonly declared: Map<string, DeclaredToolDefinition>;
  /** The fakes of the run: the eval entry gives them (see {@link useRunFakes}). */
  fakes: FakeTable;
  /** The description each hooked tool showed the model in this run, by tool name. */
  readonly shown: Map<string, string>;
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
 * Give the current run its fakes: a tool with no fake of its own answers from them in mode
 * `simulated`, by its object or by its name. Each adapter's `serve` calls it with its `fakes`.
 * Outside a run it does nothing.
 */
export function useRunFakes(fakes: readonly ToolFake[]): void {
  const scope = storage.getStore();
  if (scope) scope.fakes = new FakeTable(fakes);
}

/**
 * Declare tools in the current run: the run response lists them in `declaredTools`. A later
 * definition of the same name wins. Outside a run it does nothing.
 */
export function declareRunTools(definitions: readonly DeclaredToolDefinition[]): void {
  const scope = storage.getStore();
  if (!scope) return;
  for (const definition of definitions) scope.declared.set(definition.name, { ...definition });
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
    declared: new Map(),
    fakes: new FakeTable(),
    shown: new Map(),
  };
  return { scope, result: storage.run(scope, fn) };
}
