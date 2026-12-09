/**
 * `@ratel-ai/langgraph`: the LangGraph / LangChain adapter for Ratel. `serve(graph, { fakes })`,
 * `fake(tool, fn)` and `withRatel(tools, { agent })` run the agent on Ratel's evals (ADR 0019 of
 * ratel-ai/ratel).
 *
 * @packageDocumentation
 */

export {
  fake,
  type LangGraphServeOptions,
  type LangGraphTyping,
  langGraphToolsMapping,
  type MessagesGraph,
  serve,
  type WithRatelOptions,
  withRatel,
} from "./serve.js";
