# Changelog

All notable changes to `@ratel-ai/eve` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- In a run container of Ratel, the container ends after eve sent its spans on SIGTERM. Before, the adapter ended at once, and eve ended with it.

## [0.1.1] - 2026-12-10

### Changed

- Published by `release.yml` over OIDC, with provenance. The code is the same as 0.1.0.

## [0.1.0] - 2026-12-09

### Added

- `serve(agent, { fakes })` and the `ratel-eve` bin: the entry point of an eve agent's image for Ratel's evals. Each run's tool modes (`simulated`, `recorded`, `live`) and descriptions apply to the agent's tools.
- `fake(name, answer)`: a JSON answer for a tool in mode `simulated`.
