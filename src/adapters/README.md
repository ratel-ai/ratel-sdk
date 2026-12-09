# `src/adapters/`

Framework adapter packages: one complementary package per host framework that plugs into the `@ratel-ai/sdk` framework-adapter SPI (`ratel(config).adaptTo(adapter)`, [ADR-0013](../../docs/adr/0013-framework-adapter-spi.md)) so Ratel speaks that framework's native tool and message shapes. The core owns all state and guards; each adapter has three required codecs, optional extension hooks, and the framework's idioms.

Directories are language-prefixed (`ts-*`, `py-*`) since a framework gets one adapter per SDK language.

## Layout

- `ts-vercel-ai-sdk/` — [`@ratel-ai/vercel-ai-sdk`](ts-vercel-ai-sdk/README.md): the [Vercel AI SDK](https://sdk.vercel.ai) (`ai@^5 || ^6 || ^7`) adapter, plus `RatelOtelIntegration` on a separate `./otel` entrypoint (`ai@7` telemetry) `serve(agent, { fakes })`, `withRatel` and `fake` run an agent on Ratel's evals.
- `ts-eve/` — [`@ratel-ai/eve`](ts-eve/README.md): the [eve](https://www.npmjs.com/package/eve) adapter for Ratel sandboxes. One auth line in the eve channel, and the `ratel-eve` entry starts `eve start` and answers the run contract. Tool modes go through eve tool stubs; `serve({ fakes })` is the same entry in code.
- `ts-openai-agents/` — [`@ratel-ai/openai-agents`](ts-openai-agents/README.md): the [OpenAI Agents SDK](https://www.npmjs.com/package/@openai/agents) adapter: `serve(agent, { fakes })`, `withRatel` and `fake` run an agent on Ratel's evals.
- `ts-langgraph/` — [`@ratel-ai/langgraph`](ts-langgraph/README.md): the [LangGraph](https://www.npmjs.com/package/@langchain/langgraph) and LangChain adapter: `serve(graph, { fakes })`, `withRatel(tools)` and `fake` run an agent on Ratel's evals.
- `ts-mastra/` — [`@ratel-ai/mastra`](ts-mastra/README.md): the [Mastra](https://mastra.ai) (`@mastra/core`) adapter, plus experimental retrieval-experiment joins on its separate `./observability` entrypoint, `serve(agent, { fakes })`, `withRatel` and `fake` run an agent on Ratel's evals.
- `py-pydantic-ai/` — [`ratel-ai-pydantic-ai`](py-pydantic-ai/README.md): the [Pydantic AI](https://ai.pydantic.dev) adapter. It exports `serve(agent)`, which serves a Pydantic AI agent as a Ratel sandbox, `with_ratel(agent)`, the agent with its tools in its Ratel catalog, and `fake(tool, fn)`, a typed fake for mode `simulated`.
- `ts-claude-agent-sdk/` — [`@ratel-ai/claude-agent-sdk`](ts-claude-agent-sdk/README.md): Ratel for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk). `serve(options, { agent, fakes })` serves the agent's `query()` options on the run contract, `withRatel(options, { agent })` adds its catalog for production, `fake(tool, fn)` fakes an in-process MCP tool (typed from its zod shape), and `ratelHooks()` lets built-in and external tools run only in mode `live`.
- `py-claude-agent-sdk/` — [`ratel-ai-claude-agent-sdk`](py-claude-agent-sdk/README.md): Ratel for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) for Python. `serve(options, agent=..., fakes=[...])` serves the agent's `ClaudeAgentOptions` on the run contract, `with_ratel(options, agent=...)` adds its catalog for production, `fake(tool, fn)` fakes an in-process MCP tool, and `ratel_hooks()` lets built-in and external tools run only in mode `live`.
- `py-openai-agents/` — [`ratel-ai-openai-agents`](py-openai-agents/README.md): the [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) adapter for Python. `serve(agent, fakes=[...])` serves an agent on the run contract, `with_ratel(agent)` is a clone of the agent with its function tools and MCP tools in its Ratel catalog, and `fake(tool, fn)` fakes one tool for mode `simulated`. Hosted tools stay as they are.

## Build & test

Each package is a member of the pnpm workspace; build and test it from the repo root:

```bash
pnpm --filter @ratel-ai/vercel-ai-sdk build
pnpm --filter @ratel-ai/vercel-ai-sdk typecheck
pnpm --filter @ratel-ai/vercel-ai-sdk lint
pnpm --filter @ratel-ai/vercel-ai-sdk test
```

### Python adapters

Each `py-*` package is a uv project. Its `[tool.uv.sources]` points `ratel-ai` at `../../sdk/python`, its dev group has ruff, mypy, pytest and pytest-asyncio, and its `[tool.mypy] files` name what mypy checks. CI finds every `py-*` package and runs the same checks in it:

```bash
cd src/adapters/py-pydantic-ai
uv sync --python 3.11
uv run ruff check .
uv run mypy
uv run pytest
```

A new Python adapter copies `py-pydantic-ai/`: it exports `serve(agent)`, `with_ratel(agent)` and `fake(tool, fn)`. Inside, it maps the framework's tools onto `ratel_ai.tools.ratel_tools(tools, <adapter>)` (`read`, `wrap`, `describe`) and runs the agent through `ratel_ai.tools.serve_agent`. It never re-exports the core. It has tests in each tool mode with a scripted model, a mypy check of the fake's type, and an example.
