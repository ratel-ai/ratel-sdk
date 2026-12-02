/**
 * `@ratel-ai/claude-agent-sdk`: the Claude Agent SDK adapter of the Ratel tools hook.
 *
 * - {@link claudeAgentSdk} is the adapter that `ratelTools()` of `@ratel-ai/sdk/tools` takes for
 *   the tools of an in-process MCP server (`createSdkMcpServer`): the hook declares them to Ratel
 *   and applies the sandbox modes to their calls.
 * - {@link ratelHooks} answers the modes of the tools that Claude Code runs itself (built-in
 *   tools and external MCP servers) from a `PreToolUse` hook: `live` goes ahead, any other mode
 *   is denied.
 *
 * ```ts
 * import { ratelTools } from "@ratel-ai/sdk/tools";
 * import { claudeAgentSdk, ratelHooks } from "@ratel-ai/claude-agent-sdk";
 *
 * const shop = createSdkMcpServer({ name: "shop", tools: ratelTools([refundOrder], claudeAgentSdk()) });
 * query({ prompt, options: { mcpServers: { shop }, hooks: ratelHooks() } });
 * ```
 *
 * @packageDocumentation
 */

export { type AnySdkMcpTool, claudeAgentSdk, type ToolInput, type ToolOutput } from "./adapter.js";
export { type Hooks, INTERNAL_TOOLS, type RatelHooksOptions, ratelHooks } from "./hooks.js";
