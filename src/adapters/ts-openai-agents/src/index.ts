/**
 * `@ratel-ai/openai-agents`: the OpenAI Agents SDK adapter for Ratel. `serve(agent, { fakes })`,
 * `fake(tool, fn)` and `withRatel(agent)` run the agent on Ratel's evals (ADR 0019 of
 * ratel-ai/ratel).
 *
 * @packageDocumentation
 */

export {
  fake,
  type OpenAIAgentsServeOptions,
  type OpenAIAgentsTyping,
  openAIAgentsToolsMapping,
  serve,
  type WithRatelOptions,
  withRatel,
} from "./serve.js";
