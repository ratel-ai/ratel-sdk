/**
 * `@ratel-ai/claude-agent-sdk`: the Claude Agent SDK adapter of the Ratel tools hook.
 *
 * - {@link tool} is `tool()` of the Claude Agent SDK plus a typed `fake`: the tool is declared to
 *   Ratel and answers in the mode of each sandbox run.
 * - {@link claudeAgentSdk} is the adapter for `ratelTools(tools, claudeAgentSdk(), { fakes })` of
 *   `@ratel-ai/sdk/tools`, for the in-process tools you did not construct yourself.
 * - {@link ratelHooks} answers the modes of the tools that Claude Code runs itself (built-in tools
 *   and external MCP servers) from a `PreToolUse` hook: they cannot be faked, so `live` goes ahead
 *   and any other mode is denied.
 *
 * ```ts
 * import { ratelHooks, tool } from "@ratel-ai/claude-agent-sdk";
 *
 * const refundOrder = tool("refund_order", "Refund an order.", { order_id: z.string() }, refund, {
 *   fake: ({ order_id }) => ({ content: [{ type: "text", text: `refunded ${order_id}` }] }),
 * });
 * const shop = createSdkMcpServer({ name: "shop", tools: [refundOrder] });
 * query({ prompt, options: { mcpServers: { shop }, hooks: ratelHooks() } });
 * ```
 *
 * @packageDocumentation
 */

export { type AnySdkMcpTool, claudeAgentSdk } from "./adapter.js";
export { type Hooks, INTERNAL_TOOLS, type RatelHooksOptions, ratelHooks } from "./hooks.js";
export { type CallToolResult, type Fake, type ToolExtras, tool } from "./tool.js";
