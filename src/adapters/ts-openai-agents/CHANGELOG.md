# Changelog

All notable changes to `@ratel-ai/openai-agents` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- In a run container of Ratel, `serve` also sends the spans of the global OpenTelemetry providers on SIGTERM before the process ends, with an `@ratel-ai/sdk` that supports it.

## [0.1.1] - 2026-12-10

### Changed

- Published by `release.yml` over OIDC, with provenance. The code is the same as 0.1.0.

## [0.1.0] - 2026-12-09

### Added

- `serve(agent, { fakes })`: the entry point of the agent's image for Ratel's evals. It takes an OpenAI Agents `Agent`, and applies each run's tool modes (`simulated`, `recorded`, `live`) and tool descriptions on a clone of the agent.
- `withRatel(agent)`: the same tools in production, with their calls recorded.
- `fake(tool, fn)`: a fake for mode `simulated`, typed from the function tool; `fake("name", fn)` for a tool by its name.
