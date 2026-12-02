import type { DeclaredToolDefinition } from "../serve/contract.js";
import { keepDeclaredTool } from "../serve/declared.js";
import { activeRun } from "../serve/scope.js";
import { ToolCallError, tool } from "../serve/tool.js";
import { recordDeclaredToolDefinitions } from "../telemetry.js";

/** What the hook reads of one tool: see {@link ToolsHookMapping.read}. */
export interface ToolFacts {
  /** The name of the tool: the name the model sees. */
  name: string;
  /** The description the model sees. */
  description?: string;
  /** The JSON schema of the input. */
  inputSchema?: unknown;
}

/**
 * How one framework's tools map onto the hook. An adapter is this mapping and nothing else.
 * Each function returns a copy, never changes the tool it gets.
 */
export interface ToolsHookMapping<T> {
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
}

/** The fake of a tool in mode `simulated`: a function of its input, or a fixed answer. */
// biome-ignore lint/suspicious/noExplicitAny: each framework types the input of a tool.
export type ToolFake = ((input: any) => unknown) | string | number | boolean | null | object;

/** Options of {@link applyToolsHook}. */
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
}

// The content hash of each declared tool, by name: a definition goes out once per process.
const emittedHashes = new Map<string, string>();

/**
 * The shared core of the tools hook (`ratelTools()` of each adapter). For each tool that the
 * mapping reads, it:
 *
 * 1. declares its definition to Ratel (unless `declare: false`);
 * 2. applies the mode of the run (see `tool` of `@ratel-ai/sdk/serve`): `simulated` answers from
 *    the fake, `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the
 *    tool runs as before;
 * 3. inside a run whose request sets a description for the tool, sets that description, the one
 *    the model sees.
 *
 * It returns the tools in the shape it got: a record stays a record, a list stays a list. It
 * never builds a catalog and never loads the native engine: tool discovery stays optional.
 */
export function applyToolsHook<T, TOOLS extends Record<string, T> | readonly T[]>(
  tools: TOOLS,
  mapping: ToolsHookMapping<T>,
  options: ToolsHookOptions = {},
): TOOLS {
  const declared: DeclaredToolDefinition[] = [];
  const hook = (original: T, key: string | undefined): T => {
    const facts = mapping.read(original, key);
    if (!facts) return original;
    declared.push(definitionOf(facts));
    let hooked = withModes(original, facts.name, mapping, options.fakes ?? {});
    const description = activeRun()?.tools[facts.name]?.description;
    if (typeof description === "string" && description !== facts.description) {
      if (typeof mapping.describe !== "function") {
        throw new ToolCallError(
          "override_unsupported",
          `The run sets a description for the tool ${facts.name}, and this framework cannot change it.`,
        );
      }
      hooked = mapping.describe(hooked, description);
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
  return result as unknown as TOOLS;
}

function withModes<T>(
  original: T,
  name: string,
  mapping: ToolsHookMapping<T>,
  fakes: Record<string, ToolFake>,
): T {
  const hasFake = Object.hasOwn(fakes, name);
  const fake = fakes[name];
  return mapping.wrap(original, (input, real) =>
    tool(name, {
      execute: async () => real(),
      fake: hasFake
        ? () => (typeof fake === "function" ? (fake as (i: unknown) => unknown)(input) : fake)
        : undefined,
    })((input ?? {}) as Record<string, unknown>),
  );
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
