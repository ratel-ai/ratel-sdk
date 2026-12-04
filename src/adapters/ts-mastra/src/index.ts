/**
 * `@ratel-ai/mastra` — the Mastra adapter for Ratel. Implements the
 * `@ratel-ai/sdk` framework-adapter SPI (ADR-0013) for `@mastra/core`, so
 * `ratel(config).adaptTo(mastra())` speaks Mastra's native `Tool` (from
 * `createTool`) and `MastraDBMessage` shapes and adds a per-turn recall input
 * processor for an Agent's `inputProcessors`.
 *
 * `serve(agent, { fakes })`, `fake(tool, fn)` and `withRatel(agent)` run the agent on Ratel's
 * evals (ADR 0019 of ratel-ai/ratel).
 *
 * @packageDocumentation
 */

export { type MastraExt, type MastraOptions, type MastraTool, mastra } from "./mastra.js";
export {
  fake,
  type MastraServeOptions,
  type MastraTyping,
  mastraToolsMapping,
  serve,
  type WithRatelOptions,
  withRatel,
} from "./serve.js";
