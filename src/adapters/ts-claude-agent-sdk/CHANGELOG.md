# Changelog

All notable changes to `@ratel-ai/claude-agent-sdk` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- In a run container of Ratel, `serve` ends the process on SIGTERM when its work is done, with an `@ratel-ai/sdk` that supports it. Before, the container stayed for 5 seconds.

## [0.1.1] - 2026-12-10

### Changed

- Published by `release.yml` over OIDC, with provenance. The code is the same as 0.1.0.

## [0.1.0] - 2026-12-09

### Added

- `serve(options, { fakes })`: the entry point of the agent's image for Ratel's evals, on the run contract. Each run's tool modes (`simulated`, `recorded`, `live`) and tool descriptions apply to the in-process MCP tools.
- `withRatel(options)`: the same options in production, with the tool calls recorded.
- `fake(tool, fn)`: a fake for mode `simulated` of an in-process MCP tool.
- A `PreToolUse` hook that lets built-in and external tools run only in mode `live`.
