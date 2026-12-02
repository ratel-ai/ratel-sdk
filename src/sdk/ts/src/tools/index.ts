/**
 * `@ratel-ai/sdk/tools`: the core of the tools hook. An adapter's tool constructor (`tool` of
 * `@ratel-ai/vercel-ai-sdk`, …) calls {@link hookTool} with the framework's tool and its typed
 * fake; {@link ratelTools} hooks tools the developer did not construct, with the framework's
 * existing adapter object. A hooked tool applies the tool modes of each sandbox run and the
 * description that a run sets, and goes into the registry of declared tools. Nothing here loads
 * the native engine.
 *
 * ```ts
 * import { ratelTools } from "@ratel-ai/sdk/tools";
 * import { aiSdk } from "@ratel-ai/vercel-ai-sdk";
 *
 * const tools = ratelTools(await mcp.tools(), aiSdk(), {
 *   fakes: { search_issues: { content: [] } },
 * });
 * ```
 *
 * It also exports the ids of the capability tools, for adapters that must not load the engine.
 *
 * Context functions that the code calls on its own (not the model) use `tool` of
 * `@ratel-ai/sdk/serve`: they get the modes and are not declared.
 *
 * @packageDocumentation
 */

export {
  INVOKE_TOOL_ERROR_CAUSE,
  INVOKE_TOOL_ID,
  isInvokeToolError,
  SEARCH_CAPABILITIES_ID,
} from "../capabilities.js";
export type { DeclaredToolDefinition } from "../serve/contract.js";
export { declaredTools } from "../serve/declared.js";
export { GET_SKILL_CONTENT_ID } from "../skill-tools.js";
export {
  type Fake,
  type FakeOf,
  flushToolDefinitions,
  type HookToolOptions,
  hookTool,
  ratelTools,
  type ToolFacts,
  type ToolFakes,
  type ToolInput,
  type ToolName,
  type ToolOutput,
  type ToolsAdapter,
  type ToolsHookOptions,
  type ToolTyping,
  withFake,
} from "./hook.js";
