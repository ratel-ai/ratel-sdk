/**
 * `@ratel-ai/sdk/tools`: the shared core of the tools hook. Each adapter's `ratelTools()` is a
 * {@link ToolsHookMapping} onto {@link applyToolsHook}: it declares the full tool definitions to
 * Ratel, applies the tool modes of each sandbox run and the description that a run sets. It never
 * starts tool discovery and never loads the native engine.
 *
 * ```ts
 * import { applyToolsHook, type ToolsHookMapping } from "@ratel-ai/sdk/tools";
 *
 * const mapping: ToolsHookMapping<MyTool> = {
 *   read: (tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.schema }),
 *   wrap: (tool, call) => ({ ...tool, run: (input) => call(input, () => tool.run(input)) }),
 *   describe: (tool, description) => ({ ...tool, description }),
 * };
 * export const ratelTools = (tools: MyTool[], options?: ToolsHookOptions) =>
 *   applyToolsHook(tools, mapping, options);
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
  applyToolsHook,
  type ToolFacts,
  type ToolFake,
  type ToolsHookMapping,
  type ToolsHookOptions,
} from "./hook.js";
