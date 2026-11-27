/**
 * `@ratel-ai/openai-agents/serve`: run an OpenAI Agents SDK agent as a Ratel sandbox, with the
 * tool modes of each run. It loads `@ratel-ai/sdk/serve` only (Node built-ins).
 *
 * ```ts
 * import { Agent, run } from "@openai/agents";
 * import { serve } from "@ratel-ai/sdk/serve";
 * import { sandboxTools } from "@ratel-ai/openai-agents/serve";
 *
 * const agent = new Agent({ name: "support", instructions, tools: sandboxTools([lookupOrder, refundOrder], {
 *   fakes: { refund_order: ({ order_id }) => ({ order_id, status: "refunded" }) },
 * }) });
 * serve(async ({ input }) => ({ reply: (await run(agent, input.message)).finalOutput }));
 * ```
 *
 * @packageDocumentation
 */

import { tool as modeTool, ToolCallError } from "@ratel-ai/sdk/serve";

/** The part of a tool of `@openai/agents` that the wrapper reads. */
interface AgentTool {
  type?: string;
  name?: string;
  // biome-ignore lint/suspicious/noExplicitAny: the SDK types the context per agent.
  invoke?: (runContext: any, input: string, details?: any) => Promise<unknown>;
}

/** The fake of a tool in mode `simulated`: a function of its parsed input, or a fixed answer. */
// biome-ignore lint/suspicious/noExplicitAny: the input of a function tool is its parsed JSON.
export type Fake = ((input: any) => unknown) | string | number | boolean | null | object;

/** Options of {@link sandboxTools}. */
export interface SandboxToolsOptions {
  /**
   * The fake of each function tool, by its name, for mode `simulated`. A simulated tool with no
   * fake answers the model with an error (`no_fake`), and it never runs.
   */
  fakes?: Record<string, Fake>;
}

/**
 * The tools of an agent, each function tool wrapped so a Ratel run applies its mode:
 * `simulated` answers from the fake, `recorded` from the fixtures of the run, `live` runs the
 * tool. The name of a tool in the run is its `name`. Each call goes in the run response with its
 * mode. A refused call (`no_fake`, `no_fixture`) answers the model with the error, as a failing
 * tool does. Hosted tools (web search, file search, …) stay as they are. Outside a run, the tool
 * runs as before.
 */
export function sandboxTools<T extends AgentTool>(
  tools: readonly T[],
  options: SandboxToolsOptions = {},
): T[] {
  const fakes = options.fakes ?? {};
  return tools.map((original) => {
    const invoke = original.invoke;
    if (original.type !== "function" || typeof invoke !== "function" || !original.name) {
      return original;
    }
    const name = original.name;
    const hasFake = Object.hasOwn(fakes, name);
    const fake = fakes[name];
    const copy = Object.assign(Object.create(Object.getPrototypeOf(original)), original) as T;
    copy.invoke = async (runContext: unknown, input: string, details?: unknown) => {
      const args = parse(input);
      try {
        return await modeTool(name, {
          execute: () => invoke.call(original, runContext, input, details),
          fake: hasFake
            ? () => (typeof fake === "function" ? (fake as (i: unknown) => unknown)(args) : fake)
            : undefined,
        })(args);
      } catch (error) {
        if (error instanceof ToolCallError) return `Error (${error.code}): ${error.message}`;
        throw error;
      }
    };
    return copy;
  });
}

function parse(input: string): Record<string, unknown> {
  try {
    const value = JSON.parse(input || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : { value };
  } catch {
    return { input };
  }
}
