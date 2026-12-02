/**
 * `@ratel-ai/vercel-ai-sdk` — the Vercel AI SDK adapter for Ratel. Implements
 * the `@ratel-ai/sdk` framework-adapter SPI (ADR-0013) for `ai@^5 || ^6 || ^7`, so
 * `ratel(config).adaptTo(aiSdk())` speaks the AI SDK's native `Tool` and
 * `ModelMessage` shapes and adds the SDK-idiomatic per-turn recall helpers.
 *
 * `serve(agent, { fakes })`, `fake(tool, fn)` and `withRatel(agent)` run the agent on Ratel's
 * evals (ADR 0018 of ratel-ai/ratel).
 *
 * The `ai@7` telemetry integration lives at `@ratel-ai/vercel-ai-sdk/otel`, not
 * here: it needs `@ai-sdk/otel`, which pins its own `ai@7`. Re-exporting it from
 * this entrypoint would drag that second `ai` copy into every `ai@5`/`ai@6`
 * host's type graph.
 *
 * @packageDocumentation
 */

export { type AiSdkExt, type AiSdkOptions, aiSdk } from "./aisdk.js";
export {
  type AiSdkAgent,
  type AiSdkAgentCall,
  type AiSdkServeOptions,
  fake,
  type ServableAgent,
  serve,
  type WithRatelOptions,
  withRatel,
} from "./serve.js";
export type { AiSdkTyping } from "./tools-hook.js";
