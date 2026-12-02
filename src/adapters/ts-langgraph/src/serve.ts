/**
 * `@ratel-ai/langgraph/serve`: run a LangGraph (or LangChain) agent as a Ratel sandbox, with the
 * tool modes of each run. It loads `@ratel-ai/sdk/serve` only (Node built-ins).
 *
 * ```ts
 * import { createReactAgent } from "@langchain/langgraph/prebuilt";
 * import { serve } from "@ratel-ai/sdk/serve";
 * import { sandboxTools } from "@ratel-ai/langgraph/serve";
 *
 * const agent = createReactAgent({ llm, tools: sandboxTools([lookupOrder, refundOrder], {
 *   fakes: { refund_order: ({ order_id }) => ({ order_id, status: "refunded" }) },
 * }) });
 * serve(async ({ input }) => {
 *   const { messages } = await agent.invoke({ messages: [{ role: "user", content: input.message }] });
 *   return { reply: messages.at(-1)?.content };
 * });
 * ```
 *
 * @packageDocumentation
 */

import { tool as modeTool } from "@ratel-ai/sdk/serve";

/** The protected method of a LangChain tool (`StructuredTool`) that runs it. */
type Call = (arg: unknown, runManager?: unknown, config?: unknown) => unknown;

/** The fake of a tool in mode `simulated`: a function of its input, or a fixed answer. */
// biome-ignore lint/suspicious/noExplicitAny: the input of a tool is its parsed schema.
export type Fake = ((input: any) => unknown) | string | number | boolean | null | object;

/** Options of {@link sandboxTools}. */
export interface SandboxToolsOptions {
  /**
   * The fake of each tool, by its name, for mode `simulated`. A simulated tool with no fake fails
   * with the code `no_fake`, and it never runs. A `ToolNode` gives the model the error.
   */
  fakes?: Record<string, Fake>;
}

/**
 * The LangChain tools of an agent (`tool(fn, …)`, `DynamicStructuredTool`, a `StructuredTool`
 * class), each wrapped so a Ratel run applies its mode: `simulated` answers from the fake,
 * `recorded` from the fixtures of the run, `live` runs the tool. The schema still checks the
 * input first. The name of a tool in the run is its `name`. Each tool keeps its class. Outside a
 * run, the tool runs as before.
 */
export function sandboxTools<T extends { name?: string }>(
  tools: readonly T[],
  options: SandboxToolsOptions = {},
): T[] {
  const fakes = options.fakes ?? {};
  return tools.map((original) => {
    const call = (original as unknown as { _call?: Call })._call;
    if (typeof call !== "function" || !original.name) return original;
    const name = original.name;
    const hasFake = Object.hasOwn(fakes, name);
    const fake = fakes[name];
    const copy = Object.assign(Object.create(Object.getPrototypeOf(original)), original) as T;
    (copy as unknown as { _call: Call })._call = (arg, runManager, config) =>
      modeTool(name, {
        execute: () => call.call(original, arg, runManager, config),
        fake: hasFake
          ? () => (typeof fake === "function" ? (fake as (i: unknown) => unknown)(arg) : fake)
          : undefined,
      })((arg ?? {}) as Record<string, unknown>);
    return copy;
  });
}
