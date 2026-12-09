# Changelog

All notable changes to `ratel-ai-langgraph` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-09

### Added

- `serve(graph, fakes=...)`: the entry point of the graph's image for Ratel's evals. It invokes a messages graph and returns the last message.
- `with_ratel(tools)`: the tools to give the graph, with each run's tool modes (`simulated`, `recorded`, `live`) and tool descriptions applied.
- `fake(tool, fn)`: a fake for mode `simulated`; `fake("name", fn)` for a tool by its name.
