/**
 * `@ratel-ai/sdk/tools`: the tools hook. `ratelTools(tools, adapter, options)` declares the full
 * tool definitions to Ratel, applies the tool modes of each sandbox run and the description that a
 * run sets. The adapter is a {@link ToolsAdapter}: each adapter package exports one at its
 * `/tools` subpath. Without `discovery`, it never loads the native engine.
 *
 * ```ts
 * import { ratelTools } from "@ratel-ai/sdk/tools";
 * import { aiSdkTools } from "@ratel-ai/vercel-ai-sdk/tools";
 *
 * const tools = ratelTools({ lookupOrder, refundOrder }, aiSdkTools, {
 *   fakes: { refundOrder: { status: "refunded" } },
 * });
 * ```
 *
 * Context functions that the code calls on its own (not the model) use `tool` of
 * `@ratel-ai/sdk/serve`: they get the modes and are not declared.
 *
 * @packageDocumentation
 */

export type { DeclaredToolDefinition } from "../serve/contract.js";
export { declaredTools } from "../serve/declared.js";
export {
  type DiscoveryCollection,
  type DiscoveryTool,
  discoveryReady,
  ratelTools,
  type ToolFacts,
  type ToolFake,
  type ToolsAdapter,
  type ToolsDiscovery,
  type ToolsHookOptions,
} from "./hook.js";
