/**
 * `@ratel-ai/sdk/serve`: make the Docker image of an agent answer the Ratel run contract
 * (`protocol/sandbox/v1`). Node built-ins only: it never loads the native addon.
 *
 * ```ts
 * import { serve, simulate, tool } from "@ratel-ai/sdk/serve";
 *
 * const refundOrder = tool("refund_order", { execute: refund, fake: async ({ id }) => ({ refunded: id }) });
 * // Or let Ratel answer the simulated calls from recorded calls and a model:
 * const lookupOrder = tool("lookup_order", { execute: lookup, fake: simulate({ description: "Finds an order." }) });
 * serve(async ({ input, params }) => agent.reply(input, { model: params.model, tools: { refundOrder, lookupOrder } }));
 * ```
 *
 * @packageDocumentation
 */

export type {
  ContractError,
  DeclaredToolDefinition,
  ErrorBody,
  RunRequest,
  RunResponse,
  ToolCallRecord,
  ToolFixture,
  ToolMode,
  ToolSetting,
  Usage,
} from "./contract.js";
export { validateRunRequest } from "./contract.js";
export { FakeTable, fake, isToolFake, type ToolFake } from "./fakes.js";
export {
  currentRun,
  declareRunTools,
  type RunInfo,
  recordToolCall,
  recordUsage,
  useRunFakes,
} from "./scope.js";
export {
  createRunHandler,
  type RunArgs,
  type RunFn,
  type ServeHandle,
  type ServeOptions,
  serve,
} from "./serve.js";
export { type SimulateOptions, simulate } from "./simulate.js";
export { ToolCallError, type ToolCallInfo, type ToolHandlers, tool } from "./tool.js";
export {
  type ExecutableTool,
  type Fake,
  type Fakes,
  type InputOf,
  type ToolModesOptions,
  withToolModes,
} from "./tools.js";
