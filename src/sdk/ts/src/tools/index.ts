/**
 * `@ratel-ai/sdk/tools`: the core that each framework package builds its `serve(agent, { fakes })`,
 * `withRatel(agent)` and `fake(tool, fn)` on (ADR 0018 of ratel-ai/ratel). For adapter authors:
 *
 * - {@link agentRun} / {@link serveAgent}: the run function of an agent: the run's fakes, the
 *   standard input as messages, the flush of telemetry;
 * - {@link ratelTools}: wrap the tools where the agent's tools come together, with the run's
 *   modes and description overrides, in the agent's catalog;
 * - {@link sendAgentCatalog}: the catalog of one agent, sent at the first run and again when it
 *   changes, never at import;
 * - {@link fakeFor}: the adapter's `fake(tool, fn)`, typed from its framework's tools;
 * - {@link recordUsage}: the tokens of a run, for its response.
 *
 * Nothing here loads the native engine. It also exports the ids of the capability tools, for
 * adapters that must not load the engine.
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
export { fake, isToolFake, type ToolFake } from "../serve/fakes.js";
export { recordUsage } from "../serve/scope.js";
export type { ServeHandle, ServeOptions } from "../serve/serve.js";
export { flushTelemetry } from "../serve/telemetry.js";
export { GET_SKILL_CONTENT_ID } from "../skill-tools.js";
export {
  type AgentCall,
  type AgentMessage,
  type AgentRunOptions,
  agentRun,
  messagesOf,
  serveAgent,
} from "./agent.js";
export { refuseOutsideDescriptions, sendAgentCatalog, sendToolCatalogs } from "./catalog.js";
export {
  type Fake,
  type FakeHelper,
  type FakeOf,
  fakeFor,
  type RatelToolsOptions,
  ratelTools,
  type ToolFacts,
  type ToolInput,
  type ToolOutput,
  type ToolsAdapter,
  type ToolTyping,
  type UntypedFake,
} from "./hook.js";
