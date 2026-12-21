# `examples/`

Runnable demos of Ratel wired into real agent frameworks and protocol surfaces. Each entry is a private workspace package (not published).

## Layout

```
adaptive-ranking-ts/     Ratel adaptive usage ranking — learn from invocations, persist/reload the graph (TS)
adaptive-ranking-python/ Ratel adaptive usage ranking — the Python mirror, plus model-swap recovery
configurable-adaptive-ranking-ts/ Seed an intent graph from a baseline capture, then switch ranking on (TS)
configurable-adaptive-ranking-python/ Seeding — the Python mirror
jev-retriever-ts/ Jev as a retriever and reranker through retrieveFn / rerankerFn (TS)
jev-retriever-python/ Jev retriever and reranker — the Python mirror
local-decision-model-ts/ Open-weight decision models on this computer as rerankers, compared on 106 requests (TS)
openai-decision-retriever-ts/ OpenAI's Decisions API (beta) as a retriever and reranker (TS)
openai-decision-retriever-python/ OpenAI Decisions retriever and reranker — the Python mirror
s3-support-adaptive-ranking/ Live S3 intent graph storage smoke test (real AWS, manual-only) (TS)
s3-support-adaptive-ranking-python/ Live S3 intent graph storage smoke test — the Python mirror
platform/         Ratel Platform — client walk, runtime attach and review UI against MockPlatform or a live project
platform-python/  Ratel Platform — the ratel(platform=...) quickstart against MockPlatform (Python)
ai-sdk/           Ratel + Vercel AI SDK — top-K filtering + capability tools in ToolLoopAgent.generate
mastra/           Ratel + Mastra — capability tools + per-turn recall processor via @ratel-ai/mastra
mcp-chat/         Interactive REPL against an MCP-backed agent (Vercel AI SDK + OpenAI)
pydantic-ai/      Ratel + Pydantic AI (Python) — top-K filtering + capability tools in the agent loop
telemetry-ts/     Ratel telemetry — emit ratel.* spans via the OpenTelemetry JS SDK
telemetry-python/ Ratel telemetry — emit ratel.* spans via the OpenTelemetry Python SDK
sandbox-demo-agent/   A support agent as a Docker image for Ratel: AI SDK ToolLoopAgent, serve(agent, { fakes }), ratel.yaml (TS)
sandbox-command-agent/ A command-mode agent image with no Ratel SDK: stdin to stdout (Python)
sandbox-python-agent/  A support agent as a Docker image for Ratel: ratel_ai.serve, tool modes (Python)
```

## Conventions

- TypeScript examples are private pnpm workspace packages; Python examples are uv projects with checked-in lockfiles.
- Keep framework dependencies in the example, not in a published Ratel package.
- Provide one end-to-end entry point: a `start` script for pnpm packages or an `uv run` command for Python projects.
- Each example's README documents the exact env vars (model API keys) and the wiring pattern it illustrates.
