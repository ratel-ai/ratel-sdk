# Changelog

All notable changes to `ratel-ai` (the Python SDK) are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Each prompt read records the prompt version it served.** `prompts.get` emits a `ratel.prompt.read` span, as a child of the active span, with `ratel.prompt.name`, `ratel.prompt.version` (the published version as a string; absent for a fallback) and `ratel.prompt.source` (`platform` or `fallback`). Ratel Platform reads them to know the prompt version of each run. The span never holds the prompt text or the variables, and the SDK never changes the active span.
  With an older `ratel-ai-telemetry`, the SDK uses the same names.

### Changed

- pyo3 0.29 replaces 0.23 in the native module. Scanners report 0.23.5 for GHSA-36hh-v3qg-5jq4, but that defect came with 0.24.0, so earlier versions of this package do not have it. The wheels stay `abi3` for Python 3.9 and later, on the same platforms. A build from source no longer supports free-threaded Python 3.13 and PyPy 3.9 and 3.10, which no wheel covers.
- The `TypeError` for an argument of the wrong type no longer starts with `argument '<name>':`. On Python 3.11 and later, the name is in a note of the exception (`while processing '<name>'`); on earlier versions it is absent. The error types are the same.

### Security

- Candle 0.11.1 and tokenizers 0.23 replace 0.9 and 0.21, which brings `zip` 9.7.3 (CVE-2026-115905, -115907, -115908, -115909). Candle reads a `pytorch_model.bin` checkpoint with `zip`; the affected parts (streaming reads, extraction, legacy formats) were never used. A build from source now needs Rust 1.94 or later (was 1.88), because Candle does. The wheels need no Rust.

## [0.16.0] - 2026-12-09

### Added

- **Prompts and models from the Ratel Platform (experimental).** `ratel(platform={"experimental_agent_config": True})` fetches the prompts and models that the project publishes in the Catalog (`GET /v1/agent-config`, contract `protocol/agent-config/v1`) at start, then checks for a change with `If-None-Match` every 5 minutes (`poll_interval_ms`). `r.platform.experimental_agent_config.prompts.get(name, variables=..., fallback=...)` and `.models.get(name, fallback=...)` read the local copy synchronously and fall back to your values when the platform is unreachable or the item is not published. A failed check keeps the last good copy; a `404` (feature off for the project) serves the fallbacks. Same behavior as the TypeScript SDK. `RatelPlatformClient.agent_config.get(if_none_match=...)`, `experimental_create_agent_config` and `AgentConfigNotFoundError` are new, and `MockPlatform` serves the endpoint (`seed_prompt`, `seed_model`, `agent_config_enabled`).
- **`ratel_tools(..., send_now=True)` sends the agent's catalog at once, also outside a run.** An adapter sets it on the agent's call path, so an agent whose tools are never called still has a catalog.
- **`ratel_ai.tools`: the core of the framework adapters' `serve(agent, fakes=...)`, `with_ratel(agent)` and `fake(tool, fn)`.** `ratel_tools(tools, adapter=None, fakes=..., declare=..., discovery=...)` wraps an agent's tools with the modes of each run (`simulated`, `recorded`, `live`) and the description overrides of a run; plain functions need no adapter (name, docstring and input schema come from the function). `agent_run` and `serve_agent` give the run function of an agent, and `send_agent_catalog` sends the agent's catalog at its first run. The module never loads the native module. A simulated tool with no fake asks Ratel's simulator only in Ratel's run container (`RATEL_SECRET_NAMES` defined and `RATEL_BASE_URL` set), and fails with `no_fake` elsewhere, also in a local run with `RATEL_BASE_URL` and `RATEL_API_KEY` set.
- **`declaredTools` in the run response** of `protocol/sandbox/v1` (additive), as in `@ratel-ai/sdk`.

### Changed

- **`import ratel_ai` loads no native code.** The package root loads each export on first access, so `import ratel_ai`, `ratel_ai.tools` and `ratel_ai.serve` work on an image without the native module. `from ratel_ai import ToolCatalog` works as before.
- **`ratel_ai.serve` runs every async run on one event loop** that the process keeps, instead of a new loop per request. A run that is cancelled answers 500 `run_failed`.
- **Structured tool arguments are JSON in the run response and in fixture matching:** a Pydantic model, a dataclass or a date as its JSON, not its Python text.

- **`User-Agent` on each request to Ratel.** The Platform client, the Tool Picker, intent graph sync and the `configure_telemetry` exporters send `ratel-sdk-python/<version> python/<major>.<minor>` (the exporters put it in front of their own token). A request to another host, such as S3, does not carry it.

## [0.15.0] - 2026-11-29

### Added

- **`ratel_ai.serve`: run a Python agent image on Ratel.** `serve(run)` answers the run contract of `protocol/sandbox/v1` (`GET /ratel/health`, `POST /ratel/run`) on `$PORT`, with the same behavior as `@ratel-ai/sdk/serve`. `tool(name, execute=..., fake=...)` applies the mode of each run: `simulated` answers from `fake`, `recorded` from the fixture with the same normalized arguments, `live` from `execute`. The response lists each call with its mode, and the values of the secrets in `$RATEL_SECRET_NAMES` are redacted. `run` can be sync or async. The module uses the standard library only and never loads the native module. See `examples/sandbox-python-agent`.

### Fixed

- **Concurrent saves of a local intent graph file no longer lose updates.** A save now takes a lock file at `<path>.lock` for the revision check and the write. A second writer with an old revision gets `StaleIntentGraphError` and does not overwrite the first write. A save that waits more than 5 seconds for the lock fails with an error that names the lock and its owner. A lock from a crashed process on the same host is removed. This applies to local file storage only: S3 storage does not change. The lock, the revision check and the write run in one worker thread, so a cancelled task does not release the lock during the write.

## [0.14.0] - 2026-11-26

This is a breaking minor release. It includes all the work of the `0.13.0-rc.*` releases below. `0.13.0` has no GA release: upgrade from `0.12.x` or a `0.13.0-rc.*` straight to `0.14.0`.

### Breaking changes

- **"Cloud" is now "Platform".** `ratel-ai` is the Ratel Platform SDK, with the same interface as `@ratel-ai/sdk`. The platform client is `ratel_ai.platform` and the option is `ratel(platform=...)` (see the table).
- **The default API root is `https://app.ratel.sh/api/v1`** (before: `https://cloud.ratel.sh/api/v1`). Set `RATEL_BASE_URL` or `platform["base_url"]` to use a self-hosted platform. `configure_telemetry()` uses the same base URL for `${base_url}/traces` and `${base_url}/logs`.
- **`RATEL_CLOUD_EVENTS` and `RATEL_CLOUD_INTENT_GRAPH` are deprecated** for `RATEL_PLATFORM_EVENTS` and `RATEL_PLATFORM_INTENT_GRAPH`. The SDK still reads the old names when the new name is not set.
- **The TypeScript `@ratel-ai/cloud-sdk` is deprecated and gets no new version.** Its users move to `@ratel-ai/sdk/platform` and `@ratel-ai/sdk/otel` (see the `@ratel-ai/sdk` 0.14.0 CHANGELOG). Python users need no package change.
- **The `ratel-ai-telemetry` floor is now `>=0.6.0`**, in the base install and in the `otlp` extra. `0.6.0` has `base_url=` and `RATEL_OTLP_LOGS_ENDPOINT`.

| Cloud name (only on `main`, never published) | Platform name |
| --- | --- |
| `ratel(cloud=...)`, `r.cloud` | `ratel(platform=...)`, `r.platform` |
| `ratel_ai.cloud` | `ratel_ai.platform` |
| `RatelCloudClient` | `RatelPlatformClient` |
| `CloudError`, `CloudErrorCode` | `PlatformError`, `PlatformErrorCode` |
| `CloudConfig`, `resolve_cloud_config` | `PlatformConfig`, `resolve_platform_config` |
| `CloudHttpClient`, `CloudTransport`, `CloudResponse` | `PlatformHttpClient`, `PlatformTransport`, `PlatformResponse` |
| `CloudLogEvent`, `CloudLogger` | `PlatformLogEvent`, `PlatformLogger` |
| `ratel_cloud` | `ratel_platform` |
| `MockCloud` | `MockPlatform` |
| `RATEL_CLOUD_EVENTS`, `RATEL_CLOUD_INTENT_GRAPH` (deprecated, still read) | `RATEL_PLATFORM_EVENTS`, `RATEL_PLATFORM_INTENT_GRAPH` |
| `https://cloud.ratel.sh/api/v1` | `https://app.ratel.sh/api/v1` |

### Added

- **`ratel-ai` is the Ratel Platform SDK.** The platform is `https://app.ratel.sh` by default, or a self-hosted platform through `RATEL_BASE_URL` or `platform["base_url"]`. The default API root is `https://app.ratel.sh/api/v1`. The env switches are `RATEL_PLATFORM_EVENTS` and `RATEL_PLATFORM_INTENT_GRAPH`; the deprecated `RATEL_CLOUD_EVENTS` and `RATEL_CLOUD_INTENT_GRAPH` still apply when the new name is not set.
- **Experimental retrieval experiments, like `experimentalDefineExperiment` in `@ratel-ai/sdk`.** `experimental_define_experiment(config, events=None)` returns an `Experiment` with `select`, `warm`, `drain`, `report_invocation` and `report_outcome`. The deterministic split gives the same arm as TypeScript for the same experiment id and unit id. Shadow arms run detached with a skip-never-queue concurrency limit, and a shadow failure never changes the served result. Each arm opens a `ratel.experiment.arm` span with experiment baggage. Results, comparisons (top-1, exact order, overlap, Jaccard@K), skips, fallbacks, drops, invocations and outcomes are OpenTelemetry log events and, with `r.events`, `experiment_*` runtime events that share one event id. Validation errors are the TypeScript errors with snake_case names. New shared vectors in `protocol/v1/conformance/`: `experiment-split-vectors.json` and `experiment-agreement-vectors.json`. The new example is `examples/experiments-python`.
- **`ratel(platform=...)`: one option turns on Ratel Platform, like `ratel({ platform })` in `@ratel-ai/sdk`.** `platform=True` reads `RATEL_API_KEY` and `RATEL_BASE_URL`. A `PlatformOptions` dict sets `api_key`, `base_url`, `timeout`, `transport`, `source_id`, `events` (default on), `definitions`, `intent_graph` and `tool_picker` (default off), with the TypeScript defaults and env switches (`RATEL_PLATFORM_EVENTS=off`, `RATEL_PLATFORM_INTENT_GRAPH=off`). `r.platform` has the management clients (`skills`, `suggestions`, `intents`, `jobs`, `runtime_catalog`), `tool_picker`, and `status()`, `verify()`, `ready()`, `flush()`, `close()` and `refresh_definitions()`. With no API key, `ratel()` raises `PlatformError` (code `config`) that names `RATEL_API_KEY`. `tool_picker` with `method` or `retrieve_fn` raises. Without `platform`, `r.platform` is `None` and `ratel_ai.platform` is not imported. Called before the event loop starts, `r.platform` holds the runtime events and starts on the first awaited `r.platform` call. The new `ratel_ai.platform` package (standard library only) has the management client, `attach`, `attach_intent_graph_sync`, `ratel_platform` (the Tool Picker) and `MockPlatform`. `ratel(method=)` now defaults to `None`, which means `"bm25"`.
- **`ratel()` and `Ratel`: one construction point, like `ratel()` in `@ratel-ai/sdk`.** `ratel(method=, embedding=, recall_top_k=, facts_top_k=, events=, ...)` builds a tool catalog, a skill catalog and one `RuntimeEvents` stream with one `source_id`. The core has `tools`, `skills`, `facts` (experimental, built on first access), `events`, `catalog`, `model_tools()`, `recall()`, `ground()`, `ground_snapshot()`, `turn()`, `record_tool_call()` and `current_turn_id()`. `model_tools()` always returns the three capability tools. A tool id equal to a capability tool id raises `ValueError`. Host searches clamp `top_k` to 50. The TypeScript `adaptTo` is not ported yet.
- **Experimental definition overrides.** `RuntimeCatalog.experimental_attach_definition_overrides(source)` lets an external source own the retrieval descriptions of live tools, skills and facts, like `experimentalAttachDefinitionOverrides` in `@ratel-ai/sdk`. A complete overlay replaces the previous one, snapshots keep the local definitions, removing an override restores the local value, and a failed update restores every catalog. Invalid source responses raise `DefinitionOverlayError` with the TypeScript codes. The types live in `ratel_ai.experimental`.
- **`configure_telemetry(base_url=)` and the Ratel Platform OTLP defaults, like `@ratel-ai/sdk`.** With no endpoint, an API key or a base URL (`base_url=`, then `RATEL_BASE_URL`) sends traces to `${base_url}/traces` and logs to `${base_url}/logs` (default `https://app.ratel.sh/api/v1`). `RATEL_OTLP_LOGS_ENDPOINT` sets the logs URL. These defaults need `ratel-ai-telemetry` 0.6.0.
- `search_capabilities_tool(advertise_skills=)` pins the skills clause of the description, so the description does not change when skills register later.

## [0.13.0-rc.13] - 2026-11-22

### Changed

- **The source moved to [github.com/ratel-ai/ratel-sdk](https://github.com/ratel-ai/ratel-sdk).** The package's repository, homepage and issues links point there. No code changes from the move; the other entries in this version are the unreleased changes it also ships.

### Fixed

- **`register_mcp_server` keeps upstream tool schemas on `mcp>=2.0`.** mcp 2.0 renamed `Tool.inputSchema` / `outputSchema` to `input_schema` / `output_schema`, so every ingested tool fell back to an empty input schema and `{"type": "object"}` output schema: the model lost the argument list and BM25 lost the parameter names. Both spellings are read now, so `mcp` 1.x is unchanged.

## [0.13.0-rc.12] - 2026-10-16

### Added

- `define_plugin(retrieve=, rerank=)` declares a ranking plugin: it checks both functions are callable and returns a `RetrieverPlugin` (ADR-0028). Both are required; a ranker for one stage is a plain `RankFn` passed to the catalog.

### Removed

- **`ratel_jev_plugin` moved to [`ratel-ai-rankers-plugin`](../../rankers/python/README.md)** (ADR-0028): `from ratel_ai_rankers_plugin import ratel_jev_plugin`. Same signature and behaviour. The SDK now carries no vendor code, so a new vendor ships without an SDK release. The OpenAI Decisions plugin ships only there, as `ratel_openai_decision_plugin`. `ratel_ai._native` no longer has `JevRanker`, `JevError` or `RankerError`. The plugin package raises `ratel_ai.RetrieverError`, as before.

### Fixed

- **A disable racing an enable on another thread no longer leaves the catalog's state out of step with native.** The bookkeeping, status read and `usage_ranking_status` emit now run under the same lock as the native call, so a concurrent enable can't be overwritten by a disable's resets
- **`experimental_enable_adaptive_ranking`'s warnings point at your line, not inside `ratel_ai`.** Through `ToolCatalog` / `SkillCatalog` every misconfiguration and learn-mismatch warning was attributed to one line in the package, so Python's default filter showed only the first of each kind per process
- **A `experimental_disable_adaptive_ranking` / `experimental_rebuild_intent_graph` with no graph attached emits no `usage_ranking_status`.** It used to report `inactive` with reason `disabled` / `rebuilt` for a change that never happened
- **A trace sink or event subscriber attached after enable now receives `usage_ranking_status`.** The current status (with the last trigger's `reason`) is re-reported whenever one is installed while a graph is attached, so a consumer no longer has to subscribe before `experimental_enable_adaptive_ranking` to see it
- **Runtime events never carry the raw embedder fingerprint, endpoint URL or local model path.** `usage_ranking_status.model`, `usage_model_mismatch` and `embedder_model_mismatch` carry a redacted `name#hash` identity, and the `embedder_*` events carry the model's public name. Before, an endpoint URL with a query-string API key reached every event subscriber (core fix, surfaced through this SDK)
- **BM25 matches words like `codebase` and `database` again** (core fix, surfaced through this SDK). Since 0.13.0-rc.5 a query was stemmed twice, so a word whose stem changes on a second pass never matched any tool or skill; 0.12.0 was unaffected.

## [0.13.0-rc.11] - 2026-10-05

### Added

- Rank with your own function ([ADR 0027](../../../docs/adr/0027-custom-retriever-and-reranker-functions.md)): `method="custom"` with `retrieve_fn` ranks the whole catalog, and `reranker_fn` (with `reranker_depth`, default 50) reranks the first stage's top candidates. The function gets `(query, candidates: list[RankCandidate], top_k)` and returns a list of `{"id", "score"}`, sync or async; unknown ids are dropped, each id counts once, and scores are clamped to `[0, 1]`. Works on `ToolCatalog` and `SkillCatalog`; `search_async` only. New: `RankFn`, `RankCandidate` (`.id`, `.kind`, `.text`), `RankCandidateKind`, `RankedId`.
- `RetrieverError(message, code, *, transient=False, status=None, retry_after_secs=None)`, a `RuntimeError`. A `reranker_fn` that raises one with `transient=True` keeps the first stage's order and records `rerank_fallback:<code>` on the trace; anything else fails the search.
- `ratel_jev_plugin(url=None, api_key_env=None, model=None)` returns a `RetrieverPlugin` with `.retrieve` and `.rerank` for Jev (TypeSafe AI; key in `TYPESAFE_API_KEY`), calling Jev on a worker thread. Above 150 candidates it judges groups in parallel and fills a final question with their winners, and it drops picks below probability 0.01 (keeping the best one). It sends the query and each candidate's searchable text to TypeSafe AI.
- Built-in two-stage reranker: `reranker={"method": ..., "depth": ...}` re-scores the first stage's top `depth` (default 50) with another of `"bm25"`, `"semantic"` or `"hybrid"`, and never adds a tool the first stage missed. A catalog with a reranker or `reranker_fn` makes synchronous `search` raise.
- `search_async(..., reranker=...)`: a `RerankerConfig` replaces the catalog's reranker for one call, and `False` turns its `reranker` or `reranker_fn` off.

## [0.13.0-rc.10] - 2026-10-01

### Added

- Turn scope ([ADR 0026](../../../docs/adr/0026-turn-scope.md)): `with catalog.turn(id=None, *, user_message=None, end_user_id=None):` (or `async with`) marks one user request. Every search, skill load, and tool call inside it, across `await` and the tasks it starts, carries the turn's `turn_id` (and `end_user_id`), and one `turn_start` event opens it, with `user_message` only when you pass it (capped at 4 KiB). An explicit `turn_id` argument still wins; nested turns win over outer ones. `ratel_ai.current_turn_id()` reads the active id.
- `ToolCatalog.record_tool_call(tool_id, *, took_ms=None, error=None, turn_id=None)` records a tool your framework ran itself as `invoke_start` plus `invoke_end`/`invoke_error`, marked `origin: "external"` on the runtime-event stream. Adaptive ranking learns from it like an invoke.
- `turn_start` joins `RUNTIME_EVENT_TYPES`.
- Intent graph storage plugins ([ADR 0025](../../../docs/adr/0025-intent-graph-storage-plugins.md)): `LocalFileIntentGraphStorage` and `S3IntentGraphStorage`, the two ready-made backends for persisting adaptive ranking's `IntentGraph`. Both expose `load()`/`save()`, skip the write when `rev` is unchanged, and raise `StaleIntentGraphError` rather than clobber a concurrent writer. The local backend writes atomically via temp file + rename at `0600`; the S3 backend uses conditional writes (`If-Match`/`If-None-Match`) and needs no `boto3` — it signs with a built-in SigV4 client (#168)
- `endpoint` and `force_path_style` on `S3IntentGraphStorage` for MinIO and other S3-compatible services; `force_path_style` defaults to `True` once `endpoint` is set (#168)
- `idle_timeout_s` (default 60s) bounds both S3 calls on an idle clock — time with no data moving, not total elapsed — so a slow transfer completes but a wedged endpoint fails instead of hanging. `None` means the default (#168)

### Fixed

- **Adaptive ranking pairs an invoke with the search that offered the tool** (core fix, surfaced through this SDK). A turn that searched twice before invoking anything credited both invokes to the later query and discarded the earlier one; now each search keeps the evidence for the capability it returned. No API change — `turn_id` still means one per user message, and the README now says so.

## [0.13.0-rc.9] - 2026-10-01

### Fixed

- **BM25 matches words like `codebase` and `database` again** (core fix, surfaced through this SDK). Since 0.13.0-rc.5 a query was stemmed twice, so a word whose stem changes on a second pass never matched any tool or skill; 0.12.0 was unaffected.

## [0.13.0-rc.8] - 2026-10-01

### Added

- Intent graph storage plugins ([ADR 0025](../../../docs/adr/0025-intent-graph-storage-plugins.md)): `LocalFileIntentGraphStorage` and `S3IntentGraphStorage`, the two ready-made backends for persisting adaptive ranking's `IntentGraph`. Both expose `load()`/`save()`, skip the write when `rev` is unchanged, and raise `StaleIntentGraphError` rather than clobber a concurrent writer. The local backend writes atomically via temp file + rename at `0600`; the S3 backend uses conditional writes (`If-Match`/`If-None-Match`) and needs no `boto3` — it signs with a built-in SigV4 client (#168)
- `endpoint` and `force_path_style` on `S3IntentGraphStorage` for MinIO and other S3-compatible services; `force_path_style` defaults to `True` once `endpoint` is set (#168)
- `idle_timeout_s` (default 60s) bounds both S3 calls on an idle clock — time with no data moving, not total elapsed — so a slow transfer completes but a wedged endpoint fails instead of hanging. `None` means the default (#168)
- `search` / `skill_search` runtime events carry `base_hits` (the top-k without the usage arm) when an intent graph matched (`[]` if the base ranking was empty); it survives oversize trimming and is capped like `hits`

### Fixed

- The mismatched-`learn` warning on `experimental_enable_adaptive_ranking` no longer fires when one catalog re-enables its own graph with a different `learn`, and still fires after another catalog sharing the graph disables; the bookkeeping is now kept per catalog. Disable also resets the reported `learn` to `True`, so a later `usage_ranking_status` no longer carries the stale value
- **Adaptive ranking pairs an invoke with the search that offered the tool** (core fix, surfaced through this SDK). A turn that searched twice before invoking anything credited both invokes to the later query and discarded the earlier one; now each search keeps the evidence for the capability it returned. No API change — `turn_id` still means one per user message, and the README now says so.

## [0.13.0-rc.7] - 2026-09-24

### Added

- `experimental_enable_adaptive_ranking` now warns once, unless `warn_on_model_mismatch=False`, on four silently-wrong configurations: `learn=False` with `rebuild_on_model_change=True` (a rebuild still re-embeds and bumps `rev`); `origins="baseline"` on a live catalog (it will never learn); `graph_key` set while `learn` is not `False` (a consumed graph that is also being written into); and one `IntentGraph` enabled with a different `learn` value on the tool vs. skill catalog

## [0.13.0-rc.6] - 2026-09-25

### Added

- `learn=False` on `experimental_enable_adaptive_ranking` — rank from an intent graph without learning into it, for consuming a graph produced elsewhere (e.g. Ratel Cloud)
- `usage_ranking_status` — a `graph_key`-labeled event emitted on enable, disable, and rebuild reporting adaptive-ranking status, reason, graph revision, `learn`, and model fingerprint (ADR-0014/ADR-0020)
- `IntentGraph.model` — the embedding model the graph's centroids were built with, or `None` for a lexical graph

### Changed

- `turn_id` is now a declared, tested field of the runtime-events envelope contract (no behavior change)
- `gateway_search` now carries `turn_id` when the caller supplies one (`search_capabilities` and the legacy `search_tools` shim)
- `usage_boost`, `usage_model_mismatch`, and `usage_cluster_policy_changed` (ADR-0014) are now part of the remotely publishable event set

### Fixed

- A rejected `experimental_enable_adaptive_ranking` call (invalid `origins`/`provenance`/cluster policy) no longer corrupts the registry's tracked graph/`graph_key`/`learn`, which could otherwise leak into a later rebuild's `usage_ranking_status` event

## [0.13.0-rc.5] - 2026-09-21

### Added

- Adaptive ranking and retrieval scoring — cluster admission, negative feedback, and a readable score (#159)

### Fixed

- Key adaptive-ranking pending state by turn_id (#163)
- Report a failed tool call on both telemetry channels (#160)

## [0.13.0-rc.4] - 2026-09-02

### Changed

- **`SearchHit.normalized` and `SkillHit.normalized` are renamed to `relevance`.** **Breaking** against the `0.13.0-rc.*` prereleases only; the field has never shipped in a stable release, so `0.12.0` users are unaffected. The old name described how the number was produced rather than what it tells you, and it invited reading the value as a probability. It is not one — nothing was fitted to whether a hit was the one you went on to use. `relevance` says what it is: how well the hit matches the query, on `[0, 1]`. If you are on an rc, rename the field at your call sites; nothing else changes.

## [0.13.0-rc.3] - 2026-09-02

### Fixed

- A tool call that reports failure in its result (`isError`) now closes the `execute_tool` span as `ERROR` and emits `invoke_error`; it previously recorded as a success. Covers both the dict shape and the `mcp` client's `CallToolResult`, whose field is `isError` on mcp 1.x and `is_error` on 2.x.
- **Hybrid results could come back in the wrong order when several hits scored at the top.** Fused scores were capped at `1.0` before being sorted, so two strong hits collapsed to the same value and fell back to alphabetical order by id. This bit hardest with adaptive ranking on: a tool you use constantly could be listed below one you never use, purely because its id sorted later. Ordering now uses the uncapped score. Nothing you can read changes — `score` and `normalized` are still `[0, 1]` — only the order, and only where it was wrong. `"bm25"` and `"semantic"` were never affected.

### Added

- **`experimental_dense_weight` on `ToolCatalog` and `SkillCatalog`: the hybrid dense/lexical split.** How much of a hybrid score the semantic arm carries; BM25 takes the remainder. Default `0.7` — unchanged ranking if you do not set it — read by `"hybrid"` only. The default was measured on corpora of natural-language descriptions; a catalog keyed on exact identifiers, error codes, or internal jargon gives the lexical arm purchase those corpora do not have and will want a lower value. `0` is pure lexical, `1` pure dense. Anything outside `[0, 1]` raises `ValueError` at construction rather than being clamped, so a mistyped `70` is reported instead of silently searching at `1`. It does not scale the adaptive-ranking arm, whose share is a separate guard.

## [0.13.0-rc.2] - 2026-09-01

### Changed

- **Hybrid search fuses on normalised scores rather than rank positions.** **Breaking:** hybrid results may come back in a different order. The `normalized` field on a hybrid hit is now the fused score itself — absolute, comparable across queries, and no longer stretched so the top hit is always `1.0`. A query your catalog answers well and one it cannot answer at all used to return the same number; now they do not. `"bm25"` and `"semantic"` are unchanged. Measured on BFCL before being accepted: better than rank fusion on recall, MRR, and nDCG at every `k`, and the correct answer now scores `0.72` on average where rank fusion returned `0.03` for everything.

## [0.13.0-rc.1] - 2026-08-31

### Added

- `cluster_similarity` and `cluster_coverage` on the adaptive-ranking observation options: the two numbers that draw every cluster boundary. `cluster_similarity` is the minimum cosine a query must clear against a single cluster member, `cluster_coverage` the share of a cluster's members it must clear it against before it joins. Both were fixed constants and both are model- and corpus-dependent — a cosine of 0.70 does not mean the same thing on two embedding models, and a narrow catalog wants different granularity from a broad one — so tuning them is the only way to get sensible clusters out of a catalog whose shape the defaults were not chosen for. Values outside `(0, 1]` raise rather than clamp: a clamp would cluster at something you did not ask for, and boundaries once drawn are never redrawn. Applies to **future** admissions only; a graph keeps reporting the policy it was clustered under, and a mismatch surfaces as the `"active: policy drift"` status, which — unlike a paused status — is not fixed by rebuilding. To re-derive boundaries, replay a trace log or relearn.
- `SearchHit.normalized` and `SkillHit.normalized`: `score` mapped onto `[0, 1]` for display. The raw `score` is on three incomparable scales — unbounded BM25, bounded cosine, and an RRF sum whose magnitude is rank arithmetic — so it has never been displayable, and normalizing it yourself is how a rank position gets read as certainty. Each method now carries the rule its own scale admits: `(cos + 1) / 2` for cosine, `score / Σ idf(query terms)` for raw BM25, and min-max across the full candidate set for RRF. The first two are absolute and compare across queries; the RRF rule does not, because rank fusion has no achievable maximum — a `1.0` there means "best of what came back", not "right". **It is not a confidence:** nothing was fitted to whether the hit was the one you went on to use, so `0.8` does not mean "right 80% of the time".

## [0.12.0] - 2026-08-21

### Added

- Experimental catalog-definition telemetry. `experimental_catalog_definitions=True` publishes change-sensitive `catalog_definition` runtime events; OpenTelemetry export additionally requires `RATEL_EXPERIMENTAL_CATALOG_DEFINITIONS=true` and EventRecord content capture. Definitions use RFC 8785 canonical hashes, omit unsafe numeric schemas, and preserve critical identity fields when payloads are bounded.
- `experimental_searchable_description` on `Tool`, `Skill`, and `Fact` (ADR-0021): an override for the description component BM25 and embeddings actually rank, so retrieval text can be tuned without changing the `description` the model reads or the `body` it receives. Names stay indexed, skill and fact tags stay indexed, and for a tool the override additionally opts that entry out of schema indexing — schemas stay model-facing but stop contributing tokens. Omit it and nothing changes: tools still rank description plus schema tokens, skills and facts still rank their authored description. Experimental, so it may change or be removed without a major-version bump.

  Unlike the Rust core — where the equivalent public field is source-breaking for struct literals — this is additive here. The field is appended last on each dataclass with a `None` default, so every keyword construction is untouched. The one caveat is positional construction of `ExecutableTool`, whose `execute` sits last after the inherited fields and so shifts by one; construct it by keyword, as the SDK and its own docs do everywhere.

## [0.11.0] - 2026-08-17

### Added

- `experimental_record_baseline_turn(query, invoked=..., invoked_skills=...)` records a whole baseline turn in one call, for hosts that cannot hold a turn open while it happens — a process-per-request server where the search and the invocation that follows are different requests, on possibly different machines. Reassemble the turn from your own storage, then hand it over whole. One turn stays one observation: splitting a search with three invocations into three recorded turns counts the query three times, inflating the support that scales the boost and gates the flip. The chained `experimental_baseline_turn` builder is unchanged.

  Collect the lines with the `memory` sink and `drain_trace_events()` at the end of each request, then join them and pass the result to `experimental_build_intent_graph`. The TypeScript SDK additionally offers a `callback` trace sink for hosts sharing one long-lived catalog across concurrent requests, where draining would race; Python has no such sink yet.
- Building a graph from a log now defaults to seeding — `origins: baseline`, `provenance: seeded` — since that is what an offline build is. The common call passes nothing. Enabling live learning still defaults to `any` / `live`; changing that would alter existing behavior. Pass `origins: agent`, `provenance: live` to re-derive a graph from a period when Ratel was already serving.
- `origins` accepts `any` / `agent` / `baseline`. `direct` is a valid search origin but not a filter — learning only from searches your own code made means learning from your plumbing.
- Policy keywords are now `Literal` types (`OriginFilterOption`, `ProvenanceOption`) rather than `str`, so `origins="baselien"` is a type error rather than a runtime one. Runtime validation is unchanged for callers without a type checker.
- `experimental_enable_adaptive_ranking` accepts the same `origins` / `provenance` keywords as `experimental_build_intent_graph`, so what counts as evidence no longer depends on which path produced the graph. Defaults are unchanged, and the policy survives a `set_trace_sink`.
- `experimental_build_intent_graph(jsonl, *, origins, provenance)` on `ToolCatalog` / `ToolRegistry` builds an intent graph from a JSONL trace log, and `experimental_baseline_turn(query)` records a turn observed while Ratel serves no retrieval — name the query, name what the agent invoked, `record()`. The turn is buffered (and usable as a context manager), so a turn that fails your own quality gate is never written. Together they are the seed-first path: capture what an agent invokes on its own, build a graph offline, inspect it, then enable ranking. Every distinct query is embedded up front so clusters form densely; the returned graph is detached, so enabling stays explicit. Policy keywords default to live behavior and reject unknown values.
- `"baseline"` is now a valid `SearchOrigin`, for recording a query while Ratel observes but does not serve retrieval. Unknown origin strings still degrade to `"direct"` rather than failing a search.

## [0.10.0] - 2026-08-15

### Added

- **Runtime events stream (ADR-0020), mirroring the TypeScript SDK.** `RuntimeEvents` delivers envelope-v2 batches to subscribed handlers (sync or async) for the frozen remotely publishable v1 set `RUNTIME_EVENT_TYPES`, with event ids stable and shared with the OTel projection (`ratel.event.id`). Bounded per-subscriber queues drop oldest and surface losses as `events_dropped`; pre-existing local sinks (memory/JSONL) keep recording synchronously and losslessly. Multi-source subscribe rolls back earlier subscriptions when a later source fails. Imports cleanly on CPython 3.9 (the package floor), now guarded by a real-3.9 CI leg. Exported: `RuntimeEvents`, `RuntimeEvent`, `RuntimeEventHandler`, `RuntimeEventSubscription`, `RuntimeCatalog`, `RUNTIME_EVENT_TYPES`, and the `RUNTIME_EVENT_MAX_*` caps.

### Changed

- The default runtime-events `source_id` now also reads the service name recorded by this SDK's own telemetry configuration: `OTEL_SERVICE_NAME`, then `service.name` in `OTEL_RESOURCE_ATTRIBUTES`, then the name a programmatic `configure_telemetry(service_name=...)` / `ratel_ai_telemetry.init` installed, then `"ratel"` (ADR-0020). Env vars keep precedence, matching the OTel convention; a telemetry helper predating `recorded_service_name()` degrades to the previous behavior. Only deployments that configured telemetry programmatically without passing `source_id` see a different (now correct) identity.

## [0.9.0] - 2026-08-13

### Added

- **Experimental build-time embedding artifacts (ADR-0018).** `experimental_build_embedding_artifact` builds a mixed Tool+Skill RAT1 (Tool and Skill halves merged internally; no public merge API). Hosts own artifact persistence; the core artifact APIs accept/return bytes and perform no artifact filesystem I/O. Catalogs and registries accept `experimental_embedding_artifact` (`path` or `bytes`; default `on_miss="error"`) and warm on `register` / `replace_all` for any search method before eager document embedding on semantic/hybrid. `ToolRegistry` / `SkillRegistry` expose `experimental_build_embedding_artifact` and `experimental_warm_embeddings_from_artifact`. Failures: `ArtifactWarmError` (`.code`, `.missing` for `"Incomplete"`), `ArtifactError`, and `IncompatibleMergeError` (from incompatible Tool/Skill halves during mixed build — not a public merge function); the high-level builder may also raise `EmbedderError` or `OSError`. Shipped behind an `experimental_` prefix (the API may change until it graduates).

## [0.8.0] - 2026-08-11

### Added

- **⚠️ Experimental: facts and grounding (ADR-0017).** The Python mirror of the TS surface. Constant content the agent should always have on hand, registered and monitored like skills, reaching the model on its own host-driven path. Register with `ratel_ai.experimental.FactCatalog`, then pick one of two injection modes per turn: `ground(query, transcript)` persists into your stored history behind a re-injection freshness gate, and `ground_snapshot(query)` is the stateless per-call twin. `Pin.ALWAYS` facts ride every applicable turn; `Pin.RETRIEVED` (the default) surface only when the turn's query ranks them in, budgeted by `facts_top_k` (default 3).
- The freshness gate re-injects a fact only when its body is **absent** from the window (`never` / `evicted`) or has been **edited** (`mutated`) — never merely because a turn elapsed. Presence is the fact's own body text scanned per message: no markers, no tags, no extra tokens. `plan_injection` is the pure decision function behind it, and every decision is traced (`fact_inject` with its reason, `fact_inject_skip`, `fact_snapshot`). `ground()` takes a sequence of per-message strings and rejects a bare `str` with a `TypeError`, since a `str` is itself a `Sequence[str]` and would otherwise be iterated character by character.
- The whole surface lives in the opt-in `ratel_ai.experimental` namespace, never the root package, and constructing a catalog raises a one-time `ExperimentalWarning` (silence with `RATEL_EXPERIMENTAL_SILENCE=1`).

### Changed

- Nothing on the stable path. `search_capabilities` and the capability tools are unchanged from 0.7.0 — the tool result carries no facts, so the model's contract is unchanged.

## [0.7.0] - 2026-08-07

### Added

- **Whole-catalog skill reload: `SkillCatalog.replace_all` / `SkillRegistry.replace_all` (ADR-0015).** For a source that fetches the full skill catalog rather than individual changes — the batch *is* the catalog, so ids missing from it are removed, including ones registered in-process. Two-phase like `register`: the corpus swap lands **synchronously** (a forgotten `await` never leaves a half-applied reload) and only the embedding pass is awaited, so a reload whose embedding pass fails still reports what the swap changed. Returns a `PendingReplace` carrying the final `added` / `removed` / `updated` / `unchanged` counts; awaiting it drives the embedding pass and resolves to a plain `ReplaceOutcome`. Always `await` the result so an embedding failure raises rather than being swallowed. On failure the new corpus is live and BM25 ranks it while semantic search reports not-built until a later pass succeeds; a reload started while a dense operation owns the registry is rejected rather than blended, and reloading an unchanged catalog costs zero embeddings. `PendingReplace` and `ReplaceOutcome` are exported from `ratel_ai`.
- **`register_mcp_server` follows every `tools/list` page.** Ingestion previously read only the first page, silently dropping every tool past it on a paginated server. It now walks `nextCursor` to exhaustion (treating `""` as a valid cursor, per MCP — only an absent `nextCursor` ends pagination) across `mcp` client versions before and after 1.18, capped at 64 pages. `McpToolsListError` (with a stable `code` of `"RepeatedCursor"` or `"PaginationExceeded"`) is exported from `ratel_ai`, so a cursor loop or a runaway server is a typed failure rather than a hang. `McpServerHandle.tool_ids` now spans all pages in upstream list order.

### Fixed

- Telemetry tool-result capture records only the stable `CallToolResult` fields (`content`, `structuredContent`, `isError`). It previously dumped the whole model, so fields the `mcp` package adds or renames between versions leaked into captured content and made the recorded payload depend on the installed client version.

## [0.6.0] - 2026-07-28

> **Coming from `0.6.0rc0`?** That RC was tagged off a branch that predated 0.5.2, so it
> shipped neither the `EventRecord` content-capture fixes nor the base `ratel-ai-telemetry`
> runtime dependency. Read the 0.5.2 entry below as part of this upgrade. Upgrades from
> 0.5.2 are unaffected: for them this release is purely additive.

### Added

- **Experimental adaptive usage ranking (ADR-0014).** `IntentGraph` plus `experimental_enable_adaptive_ranking`, `experimental_rebuild_intent_graph`, `experimental_disable_adaptive_ranking`, and `experimental_adaptive_ranking_status` on `ToolCatalog` / `SkillCatalog`. The catalog learns from each search-then-invoke and boosts future rankings; persist and reload via `IntentGraph.to_json` / `from_json`, and track writes via `graph.rev`. Shipped behind an `experimental_` prefix — the API may change until it graduates.
- `rank` and `fused` on search hits: order on `rank`, and branch on `fused` to know whether the usage arm changed the ranking.
- Opt-in recovery after an embedding-model change: `experimental_enable_adaptive_ranking(graph, rebuild_on_model_change=True)` re-embeds a paused graph on the next dense search. Default off; explicit `experimental_rebuild_intent_graph()` otherwise. `experimental_adaptive_ranking_status` returns an `AdaptiveRankingStatus` that carries the paused/active state and the mismatched-model detail.

## [0.5.2] - 2026-07-26

### Changed

- `configure_telemetry(endpoint=...)` now defaults to `RATEL_OTLP_ENDPOINT`, falling back to the superseded `RATEL_URL` with a `DeprecationWarning`. `RATEL_URL` also selects the catalog source (ADR-0003), so it no longer doubles as the OTLP destination. Resolution lives in `ratel-ai-telemetry>=0.1.3`; nothing breaks here, a `RATEL_URL`-only install keeps exporting to the same endpoint.

### Fixed

- Emit content capture as structured OpenTelemetry Logs `EventRecord`s, keep tool results out of inference-output messages, and export those records through `configure_telemetry()`.
- Serialize real MCP `CallToolResult` values into telemetry instead of recording an empty string.
- Preserve heterogeneous JSON arrays losslessly despite OpenTelemetry Python 1.41's
  homogeneous-array limitation.
- Ship and require the OTel-free telemetry vocabulary version that defines the EventRecord
  contract, so base installs emit into host-owned OpenTelemetry providers.

## [0.5.1] - 2026-07-24

### Changed

- Ship the native extension built with symbol stripping and thin LTO (`[profile.release]`), materially shrinking the wheel's compiled binary. No API or behavior change.

## [0.5.0] - 2026-07-20

### Added

- `register()` accepts a single item or an iterable across tool/skill registries and catalogs.
- Configurable default, HuggingFace, local Candle, Ollama, and OpenAI-compatible
  endpoint embedding sources, with public `EmbeddingSpec`,
  `EmbeddingModelConfig`, and source-specific `TypedDict` variants.

### Changed

- **BREAKING:** `register()` now accepts a single tool/skill **or an iterable of them** and folds embedding in, returning an awaitable (`Awaitable[None]`): on a `"semantic"`/`"hybrid"` catalog it embeds the batch off the asyncio loop (GIL released), so embedding errors (model load / endpoint / auth / dimension) surface from `await register(...)`. A `"bm25"` catalog registers metadata only and never loads a model. `search()` stays synchronous BM25-only; `search_async()` covers BM25/semantic/hybrid. There is **no** `register_many()`, `build_embeddings()`, or `rebuild_embeddings()` — `register()` embeds, and recovery from a model/dimension change is to construct a new catalog and re-register.
- Capability tools await async retrieval; MCP ingestion embeds ingested tools during `register`.
- Embedding configuration is validated and retained on BM25-default catalogs for later async semantic/hybrid overrides; typed config variants are mutually exclusive.

### Fixed

- A forgotten `await` on `register()` no longer silently drops the corpus: an un-awaited call still registers the tools/skills (BM25 keeps working), and a `"semantic"`/`"hybrid"` `search_async` after an un-awaited `register()` raises an actionable "not awaited" error instead of ranking an empty corpus.

## [0.4.2] - 2026-07-11

### Changed

- `configure_telemetry()` returns a per-call shutdown handle (`handle.shutdown()` / `handle.force_flush()`) on every path — the no-override path no longer leaks `init()`'s shared provider directly. Because that provider is shared across callers, shutting one handle down stops export for all of them.

### Fixed

- `configure_telemetry()` no longer mutates a shared provider's `shutdown` method. When idempotent telemetry initialization reuses one provider, a stale handle can no longer clear a newer caller's generation-scoped content-capture override.

## [0.4.1] - 2026-07-10

### Added

- `configure_telemetry` opts into message/tool content capture programmatically: `capture_content` sets the exact `ContentCapture` mode (validated like the env var — case-insensitive, legacy boolean forms accepted — raising a `ValueError` on garbage before any exporter is wired), and `include_span_and_events` is boolean sugar (`True` → `SPAN_AND_EVENT`, `False` → `NO_CONTENT`). `capture_content` wins over `include_span_and_events`; when neither is provided, `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` keeps ruling (a provided option beats the env var, as in OTel code-over-env precedence). The returned provider's `shutdown()` restores env-driven behavior via a generation-scoped clear (`clear_content_capture`), so a stale handle shutting down late never clobbers an override a newer `configure_telemetry` installed. The `set_content_capture` / `clear_content_capture` / `ContentCapture` primitives live in `ratel_ai_telemetry`.

## [0.4.0] - 2026-07-07

### Added

- **OpenTelemetry emission.** The SDK now opens an OTel span at each funnel boundary — `execute_tool` (`gen_ai.operation.name`, `gen_ai.tool.name`, `ratel.tool.args_size_bytes`), `ratel.search` (target, `top_k`, origin, `hit_count`), `ratel.skill.load`, `ratel.upstream.register`, and `ratel.auth.flow` — alongside the existing local `record_event` stream, which is unchanged. Emission is transparent and free by default: the `opentelemetry` API and the vocabulary are imported lazily, so the base (dependency-free) install is a pure pass-through no-op, and when OpenTelemetry is present the spans flow to whatever provider is registered. Built on the OTel-free `ratel_ai_telemetry` vocabulary, so the base install stays dependency-free.
- `configure_telemetry(api_key=..., endpoint=..., headers=..., service_name=...)` convenience wiring, exported from `ratel_ai`: installs a Ratel-owned OTLP exporter (via the new `[otlp]` extra, `pip install 'ratel-ai[otlp]'`) that ships the SDK's spans to Ratel Cloud (or any OTLP endpoint) and returns the provider as a shutdown handle. Hosts already running OpenTelemetry skip it and add `ratel_span_processor` from `ratel_ai_telemetry` instead.
- Message/tool content (`ratel.search.query`, `gen_ai.tool.call.arguments` / `.result`) rides span attributes only when `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` selects a span mode (`SPAN_ONLY` / `SPAN_AND_EVENT`); default off.

## [0.3.0] - 2026-07-06

### Added

- `ToolCatalog` / `SkillCatalog` accept a default `method` (`"bm25"` | `"semantic"` | `"hybrid"`) and `search(query, top_k, origin=..., method=...)` takes a per-call override. `"bm25"` (default) is unchanged and model-free; `"semantic"` / `"hybrid"` load a local embedding model and raise `RuntimeError` if it fails to load. Exposed via the native `search_with_method` binding and the `SearchMethod` type.
- A `"semantic"`/`"hybrid"` catalog embeds each tool/skill **eagerly at `register`** (incrementally), so searches never pay the corpus-embedding cost. New `catalog.build_embeddings()` pre-computes embeddings on demand (e.g. after a bulk register). BM25 catalogs do neither. A semantic/hybrid search on a catalog with no embeddings built raises `RuntimeError` (embeddings not computed) rather than embedding during the search.

## [0.2.1-rc.1] - 2026-07-04

### Changed

- First release cut under the per-package release scheme (ADR-0008): `ratel-ai` now versions and ships independently of the core crate and JS SDK, tagged `sdk-py-v*`. No API changes since 0.2.0.

## [0.2.0] - 2026-06-16

### Changed

- **BREAKING:** `search_tools_tool` → `search_capabilities_tool` (`SEARCH_TOOLS_ID` → `SEARCH_CAPABILITIES_ID`). It now returns two independently-ranked buckets — `{ tools, skills }`. Brings the Python SDK to parity with the TypeScript SDK. The old `search_tools_tool`/`SEARCH_TOOLS_ID` are kept as deprecated aliases (see _Deprecated_), so `0.1.x` code keeps working after upgrading.

### Added

- First-class **skills**: `SkillCatalog`, `Skill`, `get_skill_content_tool` (`get_skill_content`), and the native `SkillRegistry`/`SkillHit` — the on-demand skill analogue of the tool catalog, ranked by a separate BM25 corpus.
- Skill–tool coupling: a `Skill` can declare a `tools` list, and `search_capabilities` pulls a matched skill's declared tools into the `tools` bucket — additively (beyond `topKTools`) and deduped against query hits — so the agent gets the playbook and the tools it needs in one turn.

### Deprecated

- `search_tools_tool` and `SEARCH_TOOLS_ID`. They retain their pre-0.2.0 behaviour — a tools-only `{groups}` result and the `search_tools` id — so upgrading from `0.1.x` does not break existing callers. Migrate to `search_capabilities_tool`; the aliases will be removed in a future release.

### Fixed

- Gateway error payloads carry `isError: True`; `invoke_tool` rejects a non-object `args` instead of forwarding stray top-level keys.
- `search_capabilities_tool` validates `topKTools`/`topKSkills` (declared `integer`, positive): `0`, negative, `bool`, and `float` fall back to the default, matching the TypeScript SDK exactly.
- `search_capabilities_tool` advertises the `skills` bucket and `get_skill_content` in its description only when a non-empty `SkillCatalog` is provided.

## [0.1.6] - 2026-06-10

### Added

- Initial release of the Python SDK. Binds the Rust core (`ratel-ai-core`) via PyO3, distributed as prebuilt `abi3` wheels for darwin-arm64, darwin-x64, linux-x64-gnu, linux-arm64-gnu, and win32-x64-msvc — no Rust toolchain required to install. (`v0.1.5` shipped TS-only on 2026-05-10; the first release carrying Python is the next version bump.) Binding strategy locked in [ADR-0006](../../../docs/adr/0006-native-ffi-bindings.md).
- Full feature parity with the TypeScript SDK (`@ratel-ai/sdk`):
  - `ToolRegistry` / `SearchHit` — metadata-only BM25 index (native).
  - `ToolCatalog` accepts a `trace` config (`noop` default, `memory`, or `jsonl`); captured events flow through the Rust core sink ([ADR-0007](../../../docs/adr/0007-telemetry-two-streams.md)). Exposes `record_event`, `drain_trace_events`, and an `origin` argument on `search`. `invoke` emits `invoke_start` / `invoke_end` / `invoke_error` with `args_size_bytes` and `took_ms`, and awaits coroutine executors.
  - `search_tools_tool` / `invoke_tool_tool` gateway factories with verbatim descriptions and JSON schemas from the TS SDK. `search_tools_tool` emits `gateway_search` with `origin: "agent"`; `invoke_tool_tool` emits `gateway_invoke` / `gateway_error` and handles the `needs_auth` / `on_unauthorized` path.
  - `register_mcp_server` ingests an upstream MCP `ClientSession` (optional `mcp` extra, `pip install 'ratel-ai[mcp]'`), namespacing tool ids as `<server>__<tool>` and emitting `upstream_register` / `upstream_invoke` / `upstream_error`.
- Ships type stubs (`_native.pyi`, `py.typed`) for a fully typed install.
