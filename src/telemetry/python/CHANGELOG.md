# Changelog

All notable changes to `ratel-ai-telemetry` (the Python telemetry helper) are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **`RATEL_PROMPT_READ`, `RATEL_PROMPT_NAME`, `RATEL_PROMPT_VERSION` and `RATEL_PROMPT_SOURCE`**: the `ratel.prompt.read` span and its attributes, which managed prompt (and which published version) a run read.

### Fixed

- **`init()` works with OpenTelemetry 1.46.** That release moved the logs API from `opentelemetry._logs` to `opentelemetry.logs`; `init()` finds the default logger provider in either place.

### Added

- **`init()` puts the running commit on the resource as `vcs.ref.head.revision`.** It reads the first of `RATEL_COMMIT`, `GITHUB_SHA`, `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`, `HEROKU_SLUG_COMMIT` and `SOURCE_VERSION` that holds 7 to 40 hex characters. With none set, nothing new is sent. New: `VCS_REF_HEAD_REVISION`, `COMMIT_ENV_VARS` and `otlp.commit_from_env()`.

## [0.6.0] - 2026-11-26

This is a breaking minor release for the Ratel Platform SDK (`ratel-ai` 0.14.0 needs it).

### Breaking changes

- **The OTLP endpoints default to the Ratel Platform at `https://app.ratel.sh/api/v1`.** The base URL is `base_url=`, then `RATEL_BASE_URL`, then `https://app.ratel.sh/api/v1`. With no endpoint, an API key or a base URL selects `${base_url}/traces` and `${base_url}/logs`.
- **An API key alone no longer raises `ValueError`.** `api_key=` or `RATEL_API_KEY` with no endpoint now exports to the Ratel Platform.
- **Two cases keep the old behavior.** First: a custom traces endpoint with no logs setting still sends logs to the `/v1/logs` sibling of the traces endpoint. Second: with no API key, no base URL and no endpoint, `ValueError` comes as before, so no telemetry leaves the process by accident. The error now names `RATEL_API_KEY` and `RATEL_BASE_URL`.

| Cloud name | Platform name |
| --- | --- |
| Ratel Cloud | Ratel Platform |
| `https://cloud.ratel.sh/api/v1` | `https://app.ratel.sh/api/v1` (`DEFAULT_BASE_URL`) |
| no base URL setting | `base_url=`, `RATEL_BASE_URL` (`BASE_URL_ENV`) |
| logs URL from `logs_endpoint=` or the traces sibling | `logs_endpoint=`, then `RATEL_OTLP_LOGS_ENDPOINT` (`OTLP_LOGS_ENDPOINT_ENV`), then `${base_url}/logs` |

### Added

- **The default OTLP root is the Ratel Platform at `https://app.ratel.sh/api/v1`.** Set `base_url=` or `RATEL_BASE_URL` to use a self-hosted platform.
- **The OTLP endpoints default to Ratel Platform, like `@ratel-ai/sdk`.** `resolve_otlp_config`, `init`, `ratel_span_exporter`, `ratel_log_exporter`, `ratel_span_processor` and `ratel_log_record_processor` take `base_url=` (then `RATEL_BASE_URL`, then `https://app.ratel.sh/api/v1`; trailing slashes are removed). With no endpoint, an API key or a base URL selects `${base_url}/traces` and `${base_url}/logs`. The new `RATEL_OTLP_LOGS_ENDPOINT` (`OTLP_LOGS_ENDPOINT_ENV`) sets the Logs URL after `logs_endpoint=`. A custom traces URL with no Logs setting still gives the `/v1/logs` sibling. New constants: `OTLP_LOGS_ENDPOINT_ENV`, `BASE_URL_ENV`, `DEFAULT_BASE_URL`.

### Changed

- An API key alone (`api_key=` or `RATEL_API_KEY`) no longer raises `ValueError`: it exports to Ratel Platform. The error now comes only with no key, no base URL and no endpoint, and it names `RATEL_API_KEY` and `RATEL_BASE_URL`.

## [0.5.1] - 2026-11-22

### Changed

- **The source moved to [github.com/ratel-ai/ratel-sdk](https://github.com/ratel-ai/ratel-sdk).** The package's repository, homepage and issues links point there. No code changes.

## [0.5.0] - 2026-08-21

### Added

- Experimental catalog-definition telemetry vocabulary: `RATEL_CATALOG_DEFINITION`, its `ratel.catalog.*` attribute constants, `EXPERIMENTAL_CATALOG_DEFINITIONS_ENV`, and `RATEL_CATALOG_USE_DEFINITION_OVERRIDES` for runtimes using externally-sourced definition overrides.

## [0.4.0] - 2026-08-17

### Added

- `Origin.Baseline` / `BASELINE` (`baseline`) mirrors the new local-trace origin for queries observed while Ratel is not serving retrieval. `ratel.origin` now takes `direct | agent | baseline`.

## [0.3.0] - 2026-08-15
### Added

- `recorded_service_name()` — OTel-free read of the effective `service.name` that `init()` installed (None until an enabled `init()` actually installs the provider). The identity seam (ADR-0020) the Python SDK's runtime-events default `source_id` falls back to, so a programmatic `init(service_name=...)` / `configure_telemetry(service_name=...)` no longer splits the facts-lane identity from the OTel lane. Additive: nothing else changes.

## [0.2.0] - 2026-08-11

### Added

- `SearchTarget.FACT` (`"fact"`) — the third `ratel.search.target` value, beside `TOOL` and `SKILL`, for the fact retrieval the SDKs' grounding path emits. Additive: the existing members, their values, and `SEMCONV_VERSION` are unchanged.

## [0.1.3] - 2026-07-26

### Added

- `GEN_AI_SYSTEM_INSTRUCTIONS`, `GEN_AI_INPUT_MESSAGES`, `GEN_AI_OUTPUT_MESSAGES`,
  `RATEL_TOOL_EXECUTION_DETAILS`, distinct Logs endpoint resolution, and composable
  `ratel_log_record_processor`, `ratel_log_exporter`, and `ratel_event_filter` helpers.
- `OTLP_ENDPOINT_ENV` (`RATEL_OTLP_ENDPOINT`), the dedicated OTLP traces endpoint variable, and `LEGACY_ENDPOINT_ENV` (`RATEL_URL`) naming the superseded one. `RATEL_URL` also selects the SDK's catalog source (ADR-0003), so overloading it as the OTLP destination conflated two unrelated destinations; TypeScript made the same move in `@ratel-ai/telemetry` 0.2.0.

### Changed

- `init()` now owns and shuts down matched tracer and logger providers.
- Define content events as structured OpenTelemetry Logs `EventRecord`s and reserve inference output messages for model outputs with `finish_reason`.
- `resolve_otlp_config()` resolves the endpoint as explicit `endpoint=` > `RATEL_OTLP_ENDPOINT` > `RATEL_URL`, and the missing-endpoint error names the new variable. Nothing breaks here: a `RATEL_URL`-only install keeps working and raises a `DeprecationWarning` naming the replacement. `ENDPOINT_ENV` stays exported and now equals `OTLP_ENDPOINT_ENV`, so code that sets `os.environ[ENDPOINT_ENV]` targets the new variable automatically. The `RATEL_URL` fallback is scheduled for removal in the next minor.
- `RATEL_ORIGIN` is now specified for third-party `gen_ai.*` spans a framework adapter overlays, not just Ratel's own search/invoke spans. The constant, its `direct | agent` values, and `SEMCONV_VERSION` are unchanged; only the shared vocabulary spec widened (`CONVENTIONS.md`).

## [0.1.2] - 2026-07-11

### Added

- `API_KEY_ENV` (`RATEL_API_KEY`) and API-key environment fallback. Explicit `api_key=` remains authoritative; the env fallback applies only when neither `api_key=` nor an explicit `Authorization` header is given, so ambient `RATEL_API_KEY` never clobbers a caller-supplied auth header.
- On first setup, `init(enabled=False)` returns an OTel-free no-op handle without endpoint configuration or the `[otlp]` extra; once Ratel owns the provider, repeated calls return it. `ratel_span_processor(enabled=False)` always returns a no-op processor.
- `init(span_filter=...)` filters the turnkey provider, and repeated/module-reloaded calls return the exact Ratel-owned handle while foreign providers still raise. If another `init()` wins the registration race, the loser now returns that Ratel-owned handle instead of raising.
- Public `TelemetryHandle` protocol describing `init()`'s return (`shutdown()` / `force_flush()`).

### Changed

- `init()` is now typed to return a `TelemetryHandle` (shutdown handle), not a `TracerProvider` — the disabled/no-op path no longer masquerades as a full provider. Emit spans through the global OTel API (`opentelemetry.trace.get_tracer(...)`).
- `init()` shutdown is terminal: OTel's global provider is set once per process, so after the handle's `shutdown()` a later `init()` raises instead of returning a provider whose exporter is dead. A shared handle's `shutdown()` stops export for all callers.

## [0.1.1] - 2026-07-10

### Added

- `set_content_capture(mode)`: programmatic override of the content-capture gate. While set, `content_capture_mode()` returns the given mode regardless of `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` — code-level config wins over the environment, matching how OpenTelemetry treats env vars as the fallback for programmatic configuration. The mode is validated exactly like the env var (case-insensitive, trimmed, legacy `true`/`false`/`1`/`0` forms accepted) and raises a `ValueError` naming the valid values on anything unrecognized — failing loud at config time instead of storing a value that would both disable capture and mask the env var. Pass `None` to clear unconditionally. Returns a generation token identifying the call as the current owner of the override.
- `clear_content_capture(generation)`: clears the override only when `generation` (the token returned by `set_content_capture`) still identifies the most recent set. A stale token no-ops, so an old telemetry handle shutting down late cannot clobber an override a newer caller installed and silently flip capture back to the env value.

## [0.1.0] - 2026-07-06

### Added

- The telemetry helper (ADR-0015): the full `ratel.*` vocabulary as constants (attribute keys, span/event names, `gen_ai.*` interop keys, and the `Origin`/`SearchTarget`/`AuthOutcome` value enums) pinned to OpenTelemetry semconv `gen_ai` v1.42.0.
- `init()` sugar over the OpenTelemetry Python SDK: wires an OTLP `http/protobuf` exporter to `RATEL_URL` (or `endpoint=`/`headers=`) with a `service.name` resource and batch processor, and returns the provider as a shutdown handle. `content_capture_mode()` reads the `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` gate (default off). OTel deps pinned below 1.42 to keep Python 3.9 support.
- Shared contract-against-the-pin conformance suite (`../conformance/fixtures.json`): spans built from the constants through the real SDK must emit the exact pinned keys.
- Usage example in the README (runnable end-to-end in `examples/telemetry-python`).
- `ratel_span_processor()` / `ratel_span_exporter()` + the default `ratel_signal_filter`: a composable OTLP span-processor for multi-provider coexistence. OpenTelemetry's model is one provider with many span-processors, so a partner already running one (e.g. Langfuse + the Vercel AI SDK) calls `provider.add_span_processor(ratel_span_processor(...))` to dual-export to Ratel — forwarding only the `gen_ai.*` / `ratel.*` signal (overridable via `span_filter`), so the framework's `ai.*` wrapper noise stays out of Ratel. Resolvable top-level via the lazy accessor (a plain `import ratel_ai_telemetry` still pulls no OTel).
- A regression guard that a plain `import ratel_ai_telemetry` pulls no OpenTelemetry SDK.

### Changed

- The OpenTelemetry SDK is an optional `[otlp]` extra: importing `ratel_ai_telemetry` pulls no OTel SDK (ADR-0015), so the SDK (emit), the server (read), and edge/serverless emitters take the `ratel.*` vocabulary weight-free. `init()` lives in the `ratel_ai_telemetry.otlp` submodule (behind the extra) and raises a clear "install `ratel-ai-telemetry[otlp]`" error when it is absent; a lazy top-level accessor keeps `from ratel_ai_telemetry import init` working.
- `init()` refactored onto `ratel_span_processor` (still exports every span — it owns the provider) and now raises, pointing at `ratel_span_processor`, when a `TracerProvider` is already registered globally, instead of silently no-op'ing.
- Released as an independent PyPI unit under the `telemetry-py-v*` tag prefix.
