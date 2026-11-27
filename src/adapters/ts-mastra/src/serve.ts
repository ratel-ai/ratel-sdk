/**
 * `@ratel-ai/mastra/serve`: run a Mastra agent as a Ratel sandbox, with the tool modes of each
 * run. It loads `@ratel-ai/sdk/serve` only (Node built-ins), never the native core.
 *
 * ```ts
 * import { serve } from "@ratel-ai/sdk/serve";
 * import { sandboxTools } from "@ratel-ai/mastra/serve";
 *
 * const agent = new Agent({ ..., tools: sandboxTools(tools, { fakes: { refund_order: { status: "refunded" } } }) });
 * serve(async ({ input }) => ({ reply: (await agent.generate(input.message)).text }));
 * ```
 *
 * @packageDocumentation
 */

import { type Fakes, withToolModes } from "@ratel-ai/sdk/serve";

/** The part of a Mastra tool that the wrapper reads: its `execute(inputData, context)`. */
interface ExecutableTool {
  // biome-ignore lint/suspicious/noExplicitAny: Mastra types the input and the context per tool.
  execute?: (inputData: any, context: any) => unknown;
}

/** Options of {@link sandboxTools}. */
export interface SandboxToolsOptions<TOOLS> {
  /**
   * The fake of each tool, for mode `simulated`: a function of its input, or a fixed value. A
   * simulated tool with no fake fails with the code `no_fake`, and the tool never runs.
   */
  fakes?: Fakes<TOOLS>;
}

/**
 * The tools of a Mastra agent (`createTool`), each wrapped so a Ratel run applies its mode:
 * `simulated` answers from the fake, `recorded` from the fixtures of the run, `live` runs
 * `execute`. The name of a tool in the run is its key in the record, the name the model sees.
 * Each tool keeps its class. Outside a run, `execute` runs as before.
 */
export function sandboxTools<TOOLS extends Record<string, ExecutableTool>>(
  tools: TOOLS,
  options: SandboxToolsOptions<TOOLS> = {},
): TOOLS {
  return withToolModes(tools, options);
}
