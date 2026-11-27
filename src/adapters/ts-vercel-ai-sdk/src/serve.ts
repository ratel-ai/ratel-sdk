/**
 * `@ratel-ai/vercel-ai-sdk/serve`: run an AI SDK agent as a Ratel sandbox, with the tool modes of
 * each run. It loads `@ratel-ai/sdk/serve` only (Node built-ins), never the native core.
 *
 * ```ts
 * import { serve } from "@ratel-ai/sdk/serve";
 * import { sandboxTools } from "@ratel-ai/vercel-ai-sdk/serve";
 *
 * serve(async ({ input }) => {
 *   const { text } = await generateText({
 *     model,
 *     tools: sandboxTools(tools, { fakes: { refund_order: ({ order_id }) => ({ order_id, status: "refunded" }) } }),
 *     prompt: input.message,
 *   });
 *   return { reply: text };
 * });
 * ```
 *
 * @packageDocumentation
 */

import { tool as modeTool } from "@ratel-ai/sdk/serve";

/** The part of an AI SDK `Tool` that the wrapper reads: its `execute`. */
interface ExecutableTool {
  // biome-ignore lint/suspicious/noExplicitAny: the AI SDK types the input and options per tool.
  execute?: (input: any, options: any) => unknown;
}

/** The input type of a tool. */
// biome-ignore lint/suspicious/noExplicitAny: matches any AI SDK tool.
type InputOf<T> = T extends { execute?: (input: infer I, options: any) => unknown } ? I : never;

/** The fake of a tool in mode `simulated`: a function of its input, or a fixed answer. */
export type Fake<T> = ((input: InputOf<T>) => unknown) | string | number | boolean | null | object;

/** Options of {@link sandboxTools}. */
export interface SandboxToolsOptions<TOOLS> {
  /**
   * The fake of each tool, for mode `simulated`. A simulated tool with no fake fails with the
   * code `no_fake`: the model sees an error, and the tool never runs.
   */
  fakes?: { [K in keyof TOOLS]?: Fake<TOOLS[K]> };
}

/**
 * The tools, each wrapped so a Ratel run applies its mode (see `tool` of `@ratel-ai/sdk/serve`):
 * `simulated` answers from the fake, `recorded` from the fixtures of the run, `live` runs
 * `execute`. Each call goes in the run response with its mode. Outside a run, `execute` runs as
 * before. A tool with no `execute` (a client-side tool) stays as it is.
 */
export function sandboxTools<TOOLS extends Record<string, ExecutableTool>>(
  tools: TOOLS,
  options: SandboxToolsOptions<TOOLS> = {},
): TOOLS {
  const fakes = (options.fakes ?? {}) as Record<string, unknown>;
  const wrapped: Record<string, ExecutableTool> = {};
  for (const [name, original] of Object.entries(tools)) {
    const execute = original.execute;
    if (typeof execute !== "function") {
      wrapped[name] = original;
      continue;
    }
    const hasFake = Object.hasOwn(fakes, name);
    const fake = fakes[name];
    wrapped[name] = {
      ...original,
      // One mode-aware call per tool call: the input is what the run response records.
      execute: (input: unknown, callOptions: unknown) =>
        modeTool(name, {
          execute: () => execute.call(original, input, callOptions),
          fake: hasFake
            ? () => (typeof fake === "function" ? (fake as (i: unknown) => unknown)(input) : fake)
            : undefined,
        })(input as Record<string, unknown>),
    };
  }
  return wrapped as TOOLS;
}
