import type { DeclaredToolDefinition } from "../serve/contract.js";
import { FakeTable, fake as makeFake, type ToolFake } from "../serve/fakes.js";
import { activeRun, declareRunTools } from "../serve/scope.js";
import { simulate } from "../serve/simulate.js";
import { ToolCallError, type ToolCallInfo, tool } from "../serve/tool.js";
import { keepOutsideTools, sendAgentCatalog } from "./catalog.js";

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

/** The fake of a tool by its name: a function of any input, or a fixed output. */
export type UntypedFake =
  // biome-ignore lint/suspicious/noExplicitAny: a tool known only by its name has no input type.
  | ((input: Record<string, any>, call: ToolCallInfo) => unknown)
  | object
  | string
  | number
  | boolean
  | null;

/**
 * `fake(tool, fn)` typed from a framework's tools: see {@link fakeFor}. With a tool object, `fn`
 * follows the tool's input and output; with a name (an MCP tool, a context function), it is
 * untyped.
 */
export interface FakeHelper<F extends ToolTyping> {
  /** The fake of a tool object, typed from it. */
  <T extends object>(tool: T, fn: FakeOf<F, T>): ToolFake;
  /** The fake of a tool by its name, untyped. */
  (name: string, fn: UntypedFake): ToolFake;
}

/**
 * The `fake(tool, fn)` of a framework, typed by its {@link ToolTyping}. Each adapter exports it:
 * `export const fake = fakeFor<AiSdkTyping>();`.
 */
export function fakeFor<F extends ToolTyping>(): FakeHelper<F> {
  return makeFake as FakeHelper<F>;
}

/**
 * How one framework's tools map onto the hook. Each adapter's existing adapter object carries
 * these fields. Each function returns a copy, never changes the tool it gets.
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
   * answers: outside a run, what the real tool returned, as it is; inside a run, a promise, or an
   * async iterable when a live tool streams (`async *execute`).
   */
  wrap(tool: T, call: (input: unknown, real: () => unknown) => unknown): T;
  /**
   * A copy of the tool with another description, the one the model sees. With no `describe`, a
   * run that sets a description fails with the code `override_unsupported`.
   */
  describe?(tool: T, description: string): T;
  /** Type-level only: the typing of the framework's tools. Never set at run time. */
  readonly toolTyping?: F;
}

/** Options of {@link ratelTools}. */
export interface RatelToolsOptions {
  /**
   * The agent whose tools these are. Its catalog goes out at the first call of one of its tools,
   * or at once inside a run, and again when it changes; never while hooking outside a run.
   */
  agent?: string;
  /**
   * Fakes for mode `simulated`, from `fake(tool, fn)`. They win over the run's fakes (the ones
   * the eval entry gives `serve`). Without either, a simulated call asks Ratel's simulator in
   * Ratel's run container (`RATEL_SECRET_NAMES` defined and `RATEL_BASE_URL` set), and fails with
   * `no_fake` elsewhere.
   */
  fakes?: readonly ToolFake[];
}

const HOOKED = Symbol.for("@ratel-ai/sdk.tool-hooked");

/**
 * Wrap a framework's tools for Ratel, for adapter authors: each adapter's `serve` and
 * `withRatel` call it with the tools where the agent's tools come together. Each tool:
 *
 * 1. applies the mode of the run (see `tool` of `@ratel-ai/sdk/serve`): `simulated` answers from
 *    its fake, `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the
 *    tool runs as before;
 * 2. inside a run whose request sets a description for the tool, takes that description;
 * 3. is in the agent's catalog (see {@link sendAgentCatalog}), and inside a run, in the run
 *    response's `declaredTools`.
 *
 * It returns the tools in the shape and type it got. A tool the adapter does not read (a hosted
 * tool) comes back as it is.
 */
export function ratelTools<T, TOOLS extends Record<string, T> | readonly T[]>(
  tools: TOOLS,
  adapter: ToolsAdapter<T, ToolTyping>,
  options: RatelToolsOptions = {},
): TOOLS {
  const given = new FakeTable(options.fakes ?? []);
  const definitions: DeclaredToolDefinition[] = [];
  let sent = false;
  // Outside a run, once: the catalog's hash keeps the events to one per change. Inside each run,
  // again, so each run response lists the tools.
  const sendCatalog = () => {
    if (sent && !activeRun()) return;
    sent = true;
    if (options.agent !== undefined) sendAgentCatalog(options.agent, definitions);
    else declareRunTools(definitions);
  };
  const hook = (original: T, key: string | undefined): T => {
    const facts = adapter.read(original, key);
    if (!facts) return original;
    definitions.push(definitionOf(facts));
    return hookOne(original, facts, adapter, given, sendCatalog);
  };
  const result = Array.isArray(tools)
    ? (tools as readonly T[]).map((original) => hook(original, undefined))
    : Object.fromEntries(
        Object.entries(tools as Record<string, T>).map(([key, original]) => [
          key,
          hook(original, key),
        ]),
      );
  if (activeRun()) sendCatalog();
  else keepOutsideTools(options.agent, definitions);
  return result as unknown as TOOLS;
}

function hookOne<T>(
  original: T,
  facts: ToolFacts,
  adapter: ToolsAdapter<T, ToolTyping>,
  given: FakeTable,
  sendCatalog: () => void,
): T {
  // A tool hooked before (a record wrapped twice) keeps its one wrapper: a second one would
  // record each call twice.
  let hooked = original;
  if (hookedName(original) !== facts.name) {
    hooked = adapter.wrap(original, (input, real) => {
      sendCatalog();
      // Outside a run the tool runs as before: its result as it is, a stream too.
      if (!activeRun()) return real();
      const found =
        given.find(facts.name, original) ?? activeRun()?.fakes.find(facts.name, original);
      return modeCall(facts, found, input, real);
    });
  }
  const run = activeRun();
  const description = run?.tools[facts.name]?.description;
  if (typeof description === "string" && description !== facts.description) {
    if (typeof adapter.describe !== "function") {
      throw new ToolCallError(
        "override_unsupported",
        `The run sets a description for the tool ${facts.name}, and this framework cannot change it.`,
      );
    }
    hooked = adapter.describe(hooked, description);
  }
  // What the model sees in this run: the run checks it got the description it asked for.
  run?.shown.set(
    facts.name,
    typeof description === "string" ? description : (facts.description ?? ""),
  );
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

function modeCall(
  facts: ToolFacts,
  found: { fake: unknown } | undefined,
  input: unknown,
  real: () => unknown,
): Promise<unknown> | AsyncIterable<unknown> {
  const args = (input ?? {}) as Record<string, unknown>;
  const mode = activeRun()?.tools[facts.name]?.mode ?? "simulated";
  if (mode === "live") {
    // The tool runs now: a stream goes on to the framework value by value.
    let result: unknown;
    try {
      result = real();
    } catch (error) {
      return tool(facts.name, { execute: async () => Promise.reject(error) })(args);
    }
    if (isAsyncIterable(result)) return relay(facts.name, args, result);
    return tool(facts.name, { execute: async () => result })(args);
  }
  return tool(facts.name, {
    execute: async () => real(),
    fake: fakeHandler(facts, found, input),
  })(args);
}

// A live stream, passed on value by value. The call is recorded when it ends, with its last value.
async function* relay(
  name: string,
  args: Record<string, unknown>,
  stream: AsyncIterable<unknown>,
): AsyncGenerator<unknown> {
  let last: unknown;
  let failure: { error: unknown } | undefined;
  try {
    for await (const value of stream) {
      last = value;
      yield value;
    }
  } catch (error) {
    failure = { error };
  }
  await tool(name, {
    execute: async () => (failure ? Promise.reject(failure.error) : last),
  })(args);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

// Ratel's run container: Ratel sets `RATEL_SECRET_NAMES` (empty when there are no secrets) and
// `RATEL_BASE_URL` in the container of each run and smoke check. A local process with only
// `RATEL_BASE_URL` and `RATEL_API_KEY` set is not one, nor is `ratel run --local`, which never sets
// `RATEL_BASE_URL`.
function inRatelRunContainer(): boolean {
  return process.env.RATEL_SECRET_NAMES !== undefined && !!process.env.RATEL_BASE_URL?.trim();
}

// The fake of one call: the one found, else Ratel's simulator inside Ratel's run container, else
// none (the call fails with `no_fake`).
function fakeHandler(
  facts: ToolFacts,
  found: { fake: unknown } | undefined,
  input: unknown,
): ((args: unknown, call: ToolCallInfo) => unknown) | undefined {
  if (found) {
    const answer = found.fake;
    return (_args, call) =>
      typeof answer === "function"
        ? (answer as (i: unknown, c: ToolCallInfo) => unknown)(input, call)
        : structuredClone(answer);
  }
  if (inRatelRunContainer()) {
    return simulate({ description: facts.description, schema: facts.inputSchema }) as (
      args: unknown,
      call: ToolCallInfo,
    ) => unknown;
  }
  return undefined;
}

function definitionOf(facts: ToolFacts): DeclaredToolDefinition {
  const definition: DeclaredToolDefinition = {
    name: facts.name,
    description: facts.description ?? "",
  };
  if (facts.inputSchema !== undefined) definition.inputSchema = facts.inputSchema;
  return definition;
}
