# `src/adapters/`

Framework adapter packages: one complementary package per host framework that plugs into the `@ratel-ai/sdk` framework-adapter SPI (`ratel(config).adaptTo(adapter)`, [ADR-0013](../../docs/adr/0013-framework-adapter-spi.md)) so Ratel speaks that framework's native tool and message shapes. The core owns all state and guards; each adapter has three required codecs, optional extension hooks, and the framework's idioms.

Directories are language-prefixed (`ts-*`, `py-*`) since a framework gets one adapter per SDK language.

## Layout

- `ts-vercel-ai-sdk/` — [`@ratel-ai/vercel-ai-sdk`](ts-vercel-ai-sdk/README.md): the [Vercel AI SDK](https://sdk.vercel.ai) (`ai@^5 || ^6 || ^7`) adapter, plus `RatelOtelIntegration` on a separate `./otel` entrypoint (`ai@7` telemetry) and `sandboxTools` for Ratel sandboxes on `./serve`.
- `ts-eve/` — [`@ratel-ai/eve`](ts-eve/README.md): the [eve](https://www.npmjs.com/package/eve) adapter for Ratel sandboxes. One auth line in the eve channel, and the `ratel-eve` entry starts `eve start` and answers the run contract. Tool modes go through eve tool stubs.
- `ts-openai-agents/` — [`@ratel-ai/openai-agents`](ts-openai-agents/README.md): the [OpenAI Agents SDK](https://www.npmjs.com/package/@openai/agents) adapter. `sandboxTools` on `./serve` applies the tool modes of a Ratel sandbox run to its function tools.
- `ts-langgraph/` — [`@ratel-ai/langgraph`](ts-langgraph/README.md): the [LangGraph](https://www.npmjs.com/package/@langchain/langgraph) and LangChain adapter. `sandboxTools` on `./serve` applies the tool modes of a Ratel sandbox run to LangChain tools.
- `ts-mastra/` — [`@ratel-ai/mastra`](ts-mastra/README.md): the [Mastra](https://mastra.ai) (`@mastra/core`) adapter, plus experimental retrieval-experiment joins on its separate `./observability` entrypoint, and `sandboxTools` for Ratel sandboxes on `./serve`.

## Build & test

Each package is a member of the pnpm workspace; build and test it from the repo root:

```bash
pnpm --filter @ratel-ai/vercel-ai-sdk build
pnpm --filter @ratel-ai/vercel-ai-sdk typecheck
pnpm --filter @ratel-ai/vercel-ai-sdk lint
pnpm --filter @ratel-ai/vercel-ai-sdk test
```
