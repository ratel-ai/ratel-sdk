import { tool } from "./tool.js";

/** A tool of a framework whose `execute(input, ...context)` the framework calls. */
export interface ExecutableTool {
  /** The function that the framework calls with the input of the tool and its own context. */
  // biome-ignore lint/suspicious/noExplicitAny: each framework types the input and the context.
  execute?: (input: any, ...rest: any[]) => unknown;
}

/** The input of a tool: the first argument of its `execute`. */
// biome-ignore lint/suspicious/noExplicitAny: matches the execute of any framework tool.
export type InputOf<T> = T extends { execute?: (input: infer I, ...rest: any[]) => unknown }
  ? I
  : never;

/** The fake of a tool in mode `simulated`: a function of its input, or a fixed answer. */
export type Fake<T> = ((input: InputOf<T>) => unknown) | string | number | boolean | null | object;

/** The fake of each tool, by the key of the tool. */
export type Fakes<TOOLS> = { [K in keyof TOOLS]?: Fake<TOOLS[K]> };

/** Options of {@link withToolModes}. */
export interface ToolModesOptions<TOOLS> {
  /**
   * The fake of each tool, for mode `simulated`. A simulated tool with no fake fails with the
   * code `no_fake`: the framework sees an error, and the tool never runs.
   */
  fakes?: Fakes<TOOLS>;
  /** The name of a tool in the run, from its key and the tool. Default: the key. */
  nameOf?: (key: string, tool: unknown) => string;
}

/**
 * The tools of a framework, each wrapped so a run applies its mode (see {@link tool}):
 * `simulated` answers from its fake, `recorded` from the fixtures of the run, `live` runs
 * `execute`. The framework calls the wrapped `execute` as before, with the same context. Each tool
 * keeps its class and its other fields. A tool with no `execute` stays as it is. Outside a run,
 * `execute` runs.
 */
export function withToolModes<TOOLS extends Record<string, ExecutableTool | object>>(
  tools: TOOLS,
  options: ToolModesOptions<TOOLS> = {},
): TOOLS {
  const fakes = (options.fakes ?? {}) as Record<string, unknown>;
  const wrapped: Record<string, unknown> = {};
  for (const [key, original] of Object.entries(tools)) {
    const execute = (original as ExecutableTool).execute;
    if (typeof execute !== "function") {
      wrapped[key] = original;
      continue;
    }
    const name = options.nameOf ? options.nameOf(key, original) : key;
    const hasFake = Object.hasOwn(fakes, key);
    const fake = fakes[key];
    // A copy with the same prototype, so methods and instanceof checks of the framework still work.
    const copy = Object.assign(Object.create(Object.getPrototypeOf(original)), original);
    copy.execute = (input: unknown, ...rest: unknown[]) =>
      tool(name, {
        execute: () => execute.call(original, input, ...rest),
        fake: hasFake
          ? () => (typeof fake === "function" ? (fake as (i: unknown) => unknown)(input) : fake)
          : undefined,
      })(input as Record<string, unknown>);
    wrapped[key] = copy;
  }
  return wrapped as TOOLS;
}
