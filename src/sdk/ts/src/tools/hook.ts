import type { DeclaredToolDefinition } from "../serve/contract.js";
import { declaredTools, declaredToolsVersion, keepDeclaredTool } from "../serve/declared.js";
import { activeRun } from "../serve/scope.js";
import { ToolCallError, type ToolCallInfo, tool } from "../serve/tool.js";
import { recordDeclaredToolDefinitions } from "../telemetry.js";

/** What the hook reads of one tool: see {@link ToolsAdapter.read}. */
export interface ToolFacts {
  /** The name of the tool: the name the model sees. */
  name: string;
  /** The description the model sees. */
  description?: string;
  /** The JSON schema of the input. */
  inputSchema?: unknown;
}

/**
 * The types of a framework's tools, for typed fakes. An adapter extends it and computes `input`
 * and `output` from `this["tool"]`:
 *
 * ```ts
 * interface AiSdkTyping extends ToolTyping {
 *   readonly input: this["tool"] extends Tool<infer I, any> ? I : unknown;
 *   readonly output: this["tool"] extends Tool<any, infer O> ? O : unknown;
 * }
 * ```
 */
export interface ToolTyping {
  /** The tool whose types are read. */
  readonly tool: unknown;
  /** The input of the tool. */
  readonly input: unknown;
  /** The output of the tool. */
  readonly output: unknown;
}

/** The input of a tool `T` under the typing `F` of its framework. */
export type ToolInput<F extends ToolTyping, T> = (F & {
  /** The tool whose input is read. */
  readonly tool: T;
})["input"];

/** The output of a tool `T` under the typing `F` of its framework. */
export type ToolOutput<F extends ToolTyping, T> = (F & {
  /** The tool whose output is read. */
  readonly tool: T;
})["output"];

/**
 * The fake of a tool in mode `simulated`: a function of its input that returns its output (or a
 * promise of it), or a fixed output. The function also gets the call (`{ name }`), as the fakes
 * of `tool` of `@ratel-ai/sdk/serve` do: `simulate()` fits.
 */
export type Fake<I, O> = ((input: I, call: ToolCallInfo) => O | Promise<O>) | O;

/** The fake of a tool `T` under the typing `F` of its framework. */
export type FakeOf<F extends ToolTyping, T> = Fake<ToolInput<F, T>, ToolOutput<F, T>>;

/** The literal `name` of a tool of a list, the key of its fake in {@link ToolFakes}. */
export type ToolName<E> = E extends {
  /** The name of the tool. */
  readonly name: infer N extends string;
}
  ? N
  : never;

/**
 * The fakes of a set of tools, by name: the keys of a record, or the literal `name` of each tool
 * of a list. Each fake is typed from its tool.
 */
export type ToolFakes<TOOLS, F extends ToolTyping> = TOOLS extends readonly (infer E)[]
  ? {
      [N in ToolName<E>]?: FakeOf<
        F,
        Extract<
          E,
          {
            /** The name of the tool. */
            readonly name: N;
          }
        >
      >;
    }
  : { [K in keyof TOOLS]?: FakeOf<F, TOOLS[K]> };

/**
 * How one framework's tools map onto the hook: the second argument of {@link ratelTools}. Each
 * adapter's existing adapter object carries these fields. Each function returns a copy, never
 * changes the tool it gets.
 */
export interface ToolsAdapter<T, F extends ToolTyping = ToolTyping> {
  /**
   * The name, description and input schema of a tool. `key` is its key when the tools come as a
   * record. `undefined` leaves the tool as it is, undeclared: a tool with nothing to run here (a
   * client-side or a hosted tool).
   */
  read(tool: T, key: string | undefined): ToolFacts | undefined;
  /**
   * A copy of the tool whose calls go through `call`. The copy gives `call` the input of the call
   * and a function that runs the real tool with the same arguments, and answers with what `call`
   * answers.
   */
  wrap(tool: T, call: (input: unknown, real: () => unknown) => Promise<unknown>): T;
  /**
   * A copy of the tool with another description, the one the model sees. With no `describe`, a
   * run that sets a description fails with the code `override_unsupported`.
   */
  describe?(tool: T, description: string): T;
  /** Type-level only: the typing of the framework's tools. Never set at run time. */
  readonly toolTyping?: F;
}

/** Options of {@link ratelTools}. */
export interface ToolsHookOptions<TOOLS = unknown, F extends ToolTyping = ToolTyping> {
  /**
   * The fake of each tool, by its name, for mode `simulated`: a function of its input that
   * returns its output, or a fixed output. It wins over a fake the tool carries. A simulated tool
   * with no fake fails with the code `no_fake`, and it never runs.
   */
  fakes?: ToolFakes<TOOLS, F>;
}

/** Options of {@link hookTool}. */
export interface HookToolOptions<I = unknown, O = unknown> {
  /** The name of the tool. Default: what the adapter reads. */
  name?: string;
  /** The fake of the tool. Default: the fake it carries (see {@link withFake}). */
  fake?: Fake<I, O>;
}

const FAKE = Symbol.for("@ratel-ai/sdk.tool-fake");
const HOOKED = Symbol.for("@ratel-ai/sdk.tool-hooked");

/**
 * A copy of a framework's tool that carries its fake, for a tool whose name is known only later
 * (the key of a record): {@link ratelTools} or {@link hookTool} reads it.
 */
export function withFake<T extends object>(frameworkTool: T, fake: unknown): T {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(frameworkTool)), frameworkTool);
  Object.defineProperty(copy, FAKE, { value: fake, enumerable: false });
  return copy as T;
}

/** The fake a tool carries, if any. */
function carriedFake(value: unknown): { fake: unknown } | undefined {
  if (value !== null && typeof value === "object" && Object.hasOwn(value, FAKE)) {
    return { fake: (value as Record<symbol, unknown>)[FAKE] };
  }
  return undefined;
}

/**
 * Hook one tool of a framework: an adapter's tool constructor calls it. The hooked tool keeps the
 * framework's type and:
 *
 * 1. applies the mode of the run (see `tool` of `@ratel-ai/sdk/serve`): `simulated` answers from
 *    the fake, `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the
 *    tool runs as before;
 * 2. inside a run whose request sets a description for the tool, takes that description, the one
 *    the model sees;
 * 3. goes into the registry of declared tools. Hooking does no I/O: the definitions go out when
 *    {@link flushToolDefinitions} runs, which each hooked call does.
 *
 * A tool the adapter does not read (a hosted tool) comes back as it is.
 */
export function hookTool<T, F extends ToolTyping = ToolTyping>(
  frameworkTool: T,
  adapter: ToolsAdapter<T, F>,
  options: HookToolOptions<ToolInput<F, T>, ToolOutput<F, T>> = {},
): T {
  return hookOne(frameworkTool, adapter, options.name, options);
}

function hookOne<T>(
  original: T,
  adapter: ToolsAdapter<T, ToolTyping>,
  key: string | undefined,
  options: { fake?: unknown },
): T {
  const facts = adapter.read(original, key);
  if (!facts) return original;
  // A tool hooked before (a record bound twice) keeps its one wrapper: a second would record
  // each call twice.
  const already = hookedName(original) === facts.name;
  let hooked = original;
  if (!already) {
    const fake = Object.hasOwn(options, "fake") ? { fake: options.fake } : carriedFake(original);
    keepDeclaredTool(definitionOf(facts));
    hooked = adapter.wrap(original, (input, real) => modeCall(facts.name, fake, input, real));
  }
  const description = activeRun()?.tools[facts.name]?.description;
  if (typeof description === "string" && description !== facts.description) {
    if (typeof adapter.describe !== "function") {
      throw new ToolCallError(
        "override_unsupported",
        `The run sets a description for the tool ${facts.name}, and this framework cannot change it.`,
      );
    }
    hooked = adapter.describe(hooked, description);
  }
  if (hooked !== null && typeof hooked === "object" && hookedName(hooked) !== facts.name) {
    Object.defineProperty(hooked, HOOKED, { value: facts.name, enumerable: false });
  }
  return hooked;
}

function hookedName(value: unknown): unknown {
  return value !== null && typeof value === "object"
    ? (value as Record<symbol, unknown>)[HOOKED]
    : undefined;
}

/**
 * Hook a set of tools that the developer did not construct (an MCP server's tools, a toolkit),
 * with the framework's existing adapter object: `ratelTools(await mcp.tools(), aiSdk(), { fakes })`.
 * It also names a record of tools built with an adapter's constructor: the keys are the names.
 * Each tool goes through {@link hookTool}. It returns the tools in the shape it got: a record
 * stays a record, a list stays a list, and the type stays the same.
 */
export function ratelTools<T, TOOLS extends Record<string, T> | readonly T[], F extends ToolTyping>(
  tools: TOOLS,
  adapter: ToolsAdapter<T, F>,
  options: ToolsHookOptions<NoInfer<TOOLS>, F> = {},
): TOOLS {
  const fakes = (options.fakes ?? {}) as Record<string, unknown>;
  const hook = (original: T, key: string | undefined): T => {
    const name = adapter.read(original, key)?.name;
    const given = name !== undefined && Object.hasOwn(fakes, name) ? { fake: fakes[name] } : {};
    return hookOne(original, adapter as ToolsAdapter<T, ToolTyping>, key, given);
  };
  const result = Array.isArray(tools)
    ? (tools as readonly T[]).map((original) => hook(original, undefined))
    : Object.fromEntries(
        Object.entries(tools as Record<string, T>).map(([key, original]) => [
          key,
          hook(original, key),
        ]),
      );
  return result as unknown as TOOLS;
}

function modeCall(
  name: string,
  fake: { fake: unknown } | undefined,
  input: unknown,
  real: () => unknown,
): Promise<unknown> {
  flushToolDefinitions();
  const answer = fake?.fake;
  return tool(name, {
    execute: async () => real(),
    fake: fake
      ? (_args, call) =>
          typeof answer === "function"
            ? (answer as (i: unknown, c: ToolCallInfo) => unknown)(input, call)
            : answer
      : undefined,
  })((input ?? {}) as Record<string, unknown>);
}

function definitionOf(facts: ToolFacts): DeclaredToolDefinition {
  const definition: DeclaredToolDefinition = {
    name: facts.name,
    description: facts.description ?? "",
  };
  if (facts.inputSchema !== undefined) definition.inputSchema = facts.inputSchema;
  return definition;
}

// The content hash of each declared tool that went out, by name: once per process.
const emittedHashes = new Map<string, string>();
// The version of the registry at the last flush: a flush with no new definition does nothing.
let flushedVersion = -1;

/**
 * Send the definitions of the registry that have not gone out yet, as `ratel.catalog.definition`
 * log events (when telemetry is set up). Each hooked call runs it; call it after setting up
 * telemetry to send them at once.
 */
export function flushToolDefinitions(): void {
  const version = declaredToolsVersion();
  if (version === flushedVersion) return;
  flushedVersion = version;
  recordDeclaredToolDefinitions(
    declaredTools().map((definition) => ({
      id: definition.name,
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema ?? null,
      outputSchema: null,
    })),
    emittedHashes,
  );
}

/** @internal For tests: forget which definitions went out. */
export function resetDeclaredHashes(): void {
  emittedHashes.clear();
  flushedVersion = -1;
}
