/**
 * `@ratel-ai/claude-agent-sdk`: Ratel for agents on the Claude Agent SDK.
 *
 * - {@link serve} serves the agent on Ratel's run contract: each run calls `query()` with the
 *   agent's options, and the tools of its in-process MCP servers take the run's modes.
 * - {@link withRatel} gives the agent's options the same tools and hooks for production: the
 *   tools go in the agent's catalog.
 * - {@link fake} answers a tool of an in-process MCP server in mode `simulated`, typed from it.
 * - {@link ratelHooks} answers the modes of the tools that Claude Code runs itself (built-in tools
 *   and external MCP servers) from a `PreToolUse` hook: they cannot be faked, so `live` goes ahead
 *   and any other mode is denied. `serve` and `withRatel` add it.
 *
 * ```ts
 * import { fake, serve } from "@ratel-ai/claude-agent-sdk";
 *
 * const shop = createSdkMcpServer({ name: "shop", tools: [refundOrder] });
 * await serve(
 *   { mcpServers: { shop }, allowedTools: ["mcp__shop__refund_order"] },
 *   {
 *     agent: "support",
 *     fakes: [fake(refundOrder, ({ order_id }) => ({ content: [{ type: "text", text: order_id }] }))],
 *   },
 * );
 * ```
 *
 * @packageDocumentation
 */

export type { ClaudeAgentSdkTyping } from "./adapter.js";
export { type Hooks, INTERNAL_TOOLS, type RatelHooksOptions, ratelHooks } from "./hooks.js";
export {
  type ClaudeServeOptions,
  fake,
  serve,
  type WithRatelOptions,
  withRatel,
} from "./serve.js";
