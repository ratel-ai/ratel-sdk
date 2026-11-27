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

import { type Fakes, withToolModes } from "@ratel-ai/sdk/serve";

/** The part of an AI SDK `Tool` that the wrapper reads: its `execute`. */
interface ExecutableTool {
  // biome-ignore lint/suspicious/noExplicitAny: the AI SDK types the input and options per tool.
  execute?: (input: any, options: any) => unknown;
}

/** Options of {@link sandboxTools}. */
export interface SandboxToolsOptions<TOOLS> {
  /**
   * The fake of each tool, for mode `simulated`: a function of its input, or a fixed value. A
   * simulated tool with no fake fails with the code `no_fake`: the model sees an error, and the
   * tool never runs.
   */
  fakes?: Fakes<TOOLS>;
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
  return withToolModes(tools, options);
}
