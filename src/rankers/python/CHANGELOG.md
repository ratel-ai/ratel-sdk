# Changelog

All notable changes to `ratel-ai-rankers-plugin` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- pyo3 0.29 replaces 0.23 in the native module. Scanners report 0.23.5 for GHSA-36hh-v3qg-5jq4, but that defect came with 0.24.0, so earlier versions of this package do not have it. The wheels stay `abi3` for Python 3.9 and later, on the same platforms. A build from source no longer supports free-threaded Python 3.13 and PyPy 3.9 and 3.10, which no wheel covers.
- The `TypeError` for an argument of the wrong type no longer starts with `argument '<name>':`. On Python 3.11 and later, the name is in a note of the exception (`while processing '<name>'`); on earlier versions it is absent. The error types are the same.

## [0.1.0-rc.2] - 2026-11-22

### Changed

- **The source moved to [github.com/ratel-ai/ratel-sdk](https://github.com/ratel-ai/ratel-sdk).** The package's repository, homepage and issues links point there. No code changes.

## [0.1.0-rc.1] - 2026-10-16

### Added

- First release (ADR-0028). The vendor rankers move here from `ratel-ai`:
  - `ratel_jev_plugin(url=None, api_key_env=None, model=None)` returns a `RetrieverPlugin` for Jev (TypeSafe AI; key in `TYPESAFE_API_KEY`). It moved from `ratel-ai` 0.13.0rc11.
  - `ratel_openai_decision_plugin(url=None, api_key_env=None, model=None)` returns one for OpenAI's Decisions API (public beta; key in `OPENAI_API_KEY`, model `gpt-6-luna`). A model refusal is the transient `RetrieverError` code `"Refused"`. The first plugin made emits a one-time `ExperimentalWarning`; `RATEL_EXPERIMENTAL_SILENCE=1` silences it.
  - Both send the query and each candidate's searchable text to the vendor.
- `choice_ranker_plugin(ranker)`, the shared adapter, turns any object with a `rank(query, [(id, text)], top_k, kind)` method into a plugin.
- Re-exports the SDK's plugin contract (`RankFn`, `RankCandidate`, `RankedId`, `RetrieverError`, `RetrieverPlugin`, `define_plugin`). Requires `ratel-ai>=0.13.0rc12,<1.0`.
