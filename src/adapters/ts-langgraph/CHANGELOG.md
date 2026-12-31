# Changelog

All notable changes to `@ratel-ai/langgraph` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- `serve` waits for the LangSmith traces of a run before it answers, so they are sent before the container ends. It holds the answer for at most 2 seconds.
- In a run container of Ratel, `serve` ends the process on SIGTERM when its work is done, with an `@ratel-ai/sdk` that supports it. Before, the container stayed for 5 seconds.

## [0.1.1] - 2026-12-10

### Changed

- Published by `release.yml` over OIDC, with provenance. The code is the same as 0.1.0.

## [0.1.0] - 2026-12-09

### Added

- `serve(graph, { fakes })`: the entry point of the graph's image for Ratel's evals. It invokes a messages graph and returns the last message.
- `withRatel(tools, { agent })`: the tools to give the graph, with each run's tool modes (`simulated`, `recorded`, `live`) and tool descriptions applied.
- `fake(tool, fn)`: a fake for mode `simulated`, typed from the LangChain tool; `fake("name", fn)` for a tool by its name.
