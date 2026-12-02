import type { DeclaredToolDefinition } from "../serve/contract.js";
import { keepDeclaredTool } from "../serve/declared.js";
import { activeRun } from "../serve/scope.js";
import { ToolCallError, tool } from "../serve/tool.js";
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
 * How one framework's tools map onto the hook: the second argument of {@link ratelTools}. An
 * adapter package exports one at its `/tools` subpath. Each function returns a copy, never changes
 * the tool it gets.
 */
export interface ToolsAdapter<T> {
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
  /**
   * Run the real tool with an input, outside the framework. Tool discovery calls it when the
   * catalog invokes the tool; {@link ToolsHookOptions.discovery} needs it.
   */
  execute?(tool: T, input: unknown): unknown;
}

/** A tool as a catalog of `ratel(config)` registers it. */
export interface DiscoveryTool {
  /** The catalog id: the name of the tool. */
  id: string;
  /** The name of the tool, as the model sees it. */
  name: string;
  /** The tool's own description. */
  description: string;
  /** The JSON schema of the input. */
  inputSchema: Record<string, unknown>;
  /** The JSON schema of the output: empty, the hook does not read one. */
  outputSchema: Record<string, unknown>;
  /** Runs the tool with the mode of the run. */
  execute: (input: unknown) => Promise<unknown>;
}

/** The tool collection of a `ratel(config)` instance, as tool discovery uses it. */
export interface DiscoveryCollection {
  /** Registers tools in the catalog. */
  register(...tools: DiscoveryTool[]): Promise<void>;
}

/** The part of a `ratel(config)` instance that tool discovery uses: its tool collection. */
export interface ToolsDiscovery {
  /** The tool collection of the instance. */
  readonly tools: DiscoveryCollection;
}

/** The fake of a tool in mode `simulated`: a function of its input, or a fixed answer. */
// biome-ignore lint/suspicious/noExplicitAny: each framework types the input of a tool.
export type ToolFake = ((input: any) => unknown) | string | number | boolean | null | object;

/** Options of {@link ratelTools}. */
export interface ToolsHookOptions {
  /**
   * The fake of each tool, by its name, for mode `simulated`: a function of its input, or a fixed
   * answer. A simulated tool with no fake fails with the code `no_fake`, and it never runs.
   */
  fakes?: Record<string, ToolFake>;
  /**
   * Declare the definitions to Ratel: as `ratel.catalog.definition` log events when telemetry is
   * set up, and in the `declaredTools` of each run response. Default: `true`.
   */
  declare?: boolean;
  /**
   * Opt in to tool discovery: a `ratel(config)` instance. The hook also registers the tools in
   * its catalog, and a call through the catalog applies the same modes. Without it, nothing loads
   * the native engine. Await {@link discoveryReady} for the registration to settle.
   */
  discovery?: ToolsDiscovery;
}

// The content hash of each declared tool, by name: a definition goes out once per process.
const emittedHashes = new Map<string, string>();

// The registration of the tools of each call with `discovery`, by the tools it returned.
const registrations = new WeakMap<object, Promise<void>>();

/**
 * The tools hook. For each tool that the adapter reads, it:
 *
 * 1. declares its definition to Ratel (unless `declare: false`);
 * 2. applies the mode of the run (see `tool` of `@ratel-ai/sdk/serve`): `simulated` answers from
 *    the fake, `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the
 *    tool runs as before;
 * 3. inside a run whose request sets a description for the tool, sets that description, the one
 *    the model sees.
 *
 * It returns the tools in the shape it got: a record stays a record, a list stays a list. Without
 * `discovery` it never builds a catalog and never loads the native engine.
 *
 * ```ts
 * import { ratelTools } from "@ratel-ai/sdk/tools";
 * import { aiSdkTools } from "@ratel-ai/vercel-ai-sdk/tools";
 *
 * const tools = ratelTools({ lookupOrder, refundOrder }, aiSdkTools, { fakes });
 * ```
 */
export function ratelTools<T, TOOLS extends Record<string, T> | readonly T[]>(
  tools: TOOLS,
  adapter: ToolsAdapter<T>,
  options: ToolsHookOptions = {},
): TOOLS {
  const fakes = options.fakes ?? {};
  if (options.discovery && typeof adapter.execute !== "function") {
    throw new TypeError("ratel: tool discovery needs an adapter with execute");
  }
  const declared: DeclaredToolDefinition[] = [];
  const discovered: DiscoveryTool[] = [];
  const hook = (original: T, key: string | undefined): T => {
    const facts = adapter.read(original, key);
    if (!facts) return original;
    declared.push(definitionOf(facts));
    if (options.discovery) discovered.push(discoveryTool(original, facts, adapter, fakes));
    let hooked = withModes(original, facts.name, adapter, fakes);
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
    return hooked;
  };
  const result = Array.isArray(tools)
    ? (tools as readonly T[]).map((original) => hook(original, undefined))
    : Object.fromEntries(
        Object.entries(tools as Record<string, T>).map(([key, original]) => [
          key,
          hook(original, key),
        ]),
      );
  if (options.declare !== false) declare(declared);
  if (options.discovery) {
    const registration = options.discovery.tools.register(...discovered);
    // Kept for discoveryReady; a failure surfaces there, never as an unhandled rejection.
    registration.catch(() => {});
    registrations.set(result as object, registration);
  }
  return result as unknown as TOOLS;
}

/**
 * The registration of tools that {@link ratelTools} returned with `discovery`: it settles when
 * the catalog has them, and rejects when the catalog refused them. Resolves at once for tools
 * hooked without `discovery`.
 */
export function discoveryReady(tools: object): Promise<void> {
  return registrations.get(tools) ?? Promise.resolve();
}

function discoveryTool<T>(
  original: T,
  facts: ToolFacts,
  adapter: ToolsAdapter<T>,
  fakes: Record<string, ToolFake>,
): DiscoveryTool {
  const execute = adapter.execute as NonNullable<ToolsAdapter<T>["execute"]>;
  const schema = facts.inputSchema;
  return {
    id: facts.name,
    name: facts.name,
    description: facts.description ?? "",
    inputSchema:
      schema && typeof schema === "object"
        ? (schema as Record<string, unknown>)
        : { type: "object" },
    outputSchema: {},
    execute: (input) => modeCall(facts.name, fakes, input, () => execute(original, input)),
  };
}

function withModes<T>(
  original: T,
  name: string,
  mapping: ToolsAdapter<T>,
  fakes: Record<string, ToolFake>,
): T {
  return mapping.wrap(original, (input, real) => modeCall(name, fakes, input, real));
}

function modeCall(
  name: string,
  fakes: Record<string, ToolFake>,
  input: unknown,
  real: () => unknown,
): Promise<unknown> {
  const hasFake = Object.hasOwn(fakes, name);
  const fake = fakes[name];
  return tool(name, {
    execute: async () => real(),
    fake: hasFake
      ? () => (typeof fake === "function" ? (fake as (i: unknown) => unknown)(input) : fake)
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

function declare(definitions: readonly DeclaredToolDefinition[]): void {
  for (const definition of definitions) keepDeclaredTool(definition);
  recordDeclaredToolDefinitions(
    definitions.map((definition) => ({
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
}
