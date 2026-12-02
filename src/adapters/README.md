# `src/adapters/`

Framework adapter packages: one complementary package per host framework that plugs into the `@ratel-ai/sdk` framework-adapter SPI (`ratel(config).adaptTo(adapter)`, [ADR-0013](../../docs/adr/0013-framework-adapter-spi.md)) so Ratel speaks that framework's native tool and message shapes. The core owns all state and guards; each adapter has three required codecs, optional extension hooks, and the framework's idioms.

Directories are language-prefixed (`ts-*`, `py-*`) since a framework gets one adapter per SDK language.

## Layout

- `ts-vercel-ai-sdk/` — [`@ratel-ai/vercel-ai-sdk`](ts-vercel-ai-sdk/README.md): the [Vercel AI SDK](https://sdk.vercel.ai) (`ai@^5 || ^6 || ^7`) adapter, plus `RatelOtelIntegration` on a separate `./otel` entrypoint (`ai@7` telemetry).
- `ts-mastra/` — [`@ratel-ai/mastra`](ts-mastra/README.md): the [Mastra](https://mastra.ai) (`@mastra/core`) adapter, plus experimental retrieval-experiment joins on its separate `./observability` entrypoint.
- `py-pydantic-ai/` — [`ratel-ai-pydantic-ai`](py-pydantic-ai/README.md): the [Pydantic AI](https://ai.pydantic.dev) adapter. It exports `pydantic_ai`, the mapping of Pydantic AI tools for `ratel_ai.tools.ratel_tools(tools, pydantic_ai)`, which declares the tools and applies the tool modes of each sandbox run.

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

A new Python adapter copies `py-pydantic-ai/`: it exports the mapping of the framework's tools (`read`, `wrap`, `describe`) for `ratel_ai.tools.ratel_tools(tools, <mapping>)`, and never the hook itself. It has tests in each tool mode with a scripted model, and an example.
