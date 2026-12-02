import {
  type AnyZodRawShape,
  type InferShape,
  type SdkMcpToolDefinition,
  tool as sdkTool,
} from "@anthropic-ai/claude-agent-sdk";
import type { ToolCallInfo } from "@ratel-ai/sdk/serve";
import { ratelTools, type ToolFake } from "@ratel-ai/sdk/tools";
import { claudeAgentSdk } from "./adapter.js";

/** The answer of a tool: a `CallToolResult` of `@modelcontextprotocol/sdk`. */
export type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;

/**
 * The fake of a tool, for mode `simulated`: a function of the tool's input that returns what the
 * tool returns (or a promise of it), or that answer itself. `simulate()` of `@ratel-ai/sdk/serve`
 * is a fake like any other.
 */
export type Fake<Schema extends AnyZodRawShape> =
  | ((args: InferShape<Schema>, call: ToolCallInfo) => CallToolResult | Promise<CallToolResult>)
  | CallToolResult;

/** The last argument of {@link tool}: the Claude Agent SDK's own, plus `fake`. */
export type ToolExtras<Schema extends AnyZodRawShape> = NonNullable<
  Parameters<typeof sdkTool<Schema>>[4]
> & {
  /**
   * The answer of the tool in mode `simulated`. With no fake, a simulated call answers the model
   * with a `no_fake` error, and the tool does not run.
   */
  fake?: Fake<Schema>;
};

/**
 * `tool()` of the Claude Agent SDK, plus `fake`. It takes the same arguments and returns the same
 * `SdkMcpToolDefinition`, for `createSdkMcpServer({ tools })`:
 *
 * ```ts
 * import { tool } from "@ratel-ai/claude-agent-sdk"; // was: from "@anthropic-ai/claude-agent-sdk"
 *
 * const refundOrder = tool(
 *   "refund_order",
 *   "Refund a paid order in full.",
 *   { order_id: z.string() },
 *   async ({ order_id }) => ({ content: [{ type: "text", text: await refund(order_id) }] }),
 *   { fake: ({ order_id }) => ({ content: [{ type: "text", text: `refunded ${order_id}` }] }) },
 * );
 * ```
 *
 * `fake` is typed from the tool: it takes the tool's input and returns a `CallToolResult`. The
 * tool goes through the tools hook of `@ratel-ai/sdk/tools`: it is declared to Ratel (name,
 * description, input JSON schema), each call answers in the mode of the sandbox run (`simulated`
 * from `fake`, `recorded` from the run's fixtures, `live` from `handler`), and its description is
 * the one the run sets, when it sets one. Outside a run, it is the tool it was before.
 *
 * Build the MCP server inside the function that `serve()` runs: `createSdkMcpServer()` copies the
 * description, and a run's description reaches the model only through a server built in that run.
 */
export function tool<Schema extends AnyZodRawShape>(
  name: string,
  description: string,
  inputSchema: Schema,
  handler: (args: InferShape<Schema>, extra: unknown) => Promise<CallToolResult>,
  extras: ToolExtras<Schema> = {},
): SdkMcpToolDefinition<Schema> {
  const { fake, ...sdkExtras } = extras;
  const base = sdkTool(name, description, inputSchema, handler, sdkExtras);
  const fakes: Record<string, ToolFake> = {};
  if (typeof fake === "function") {
    // The core calls a fake with the input only: give it the call too, as simulate() reads it.
    fakes[name] = (args: InferShape<Schema>) => fake(args, { name });
  } else if (fake !== undefined) {
    fakes[name] = fake;
  }
  const [hooked] = ratelTools([base], claudeAgentSdk(), { fakes });
  const result = hooked as SdkMcpToolDefinition<Schema>;
  // The description reads the run: the core applies the description a run sets.
  Object.defineProperty(result, "description", {
    configurable: true,
    enumerable: true,
    get: () => ratelTools([base], claudeAgentSdk(), { declare: false })[0]?.description,
  });
  return result;
}
