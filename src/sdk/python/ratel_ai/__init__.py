"""The Ratel Platform SDK for Python — context engineering for AI agents at runtime.

Mirrors the public surface of the TypeScript SDK (`@ratel-ai/sdk`):
- `ratel(...)` / `Ratel` — the one construction point: shared tool, skill and
  fact catalogs, the three capability tools, recall and one event stream.
- `ToolRegistry` / `SearchHit`, `SkillRegistry` / `SkillHit` — metadata
  registries with synchronous BM25 and explicit async dense retrieval, one per
  corpus.
- `ToolCatalog` / `ExecutableTool` — registry plus executable handlers.
- `SkillCatalog` / `Skill` — the on-demand skill analogue of `ToolCatalog`.
- `search_capabilities_tool` / `invoke_tool_tool` / `get_skill_content_tool` —
  framework-neutral capability tools.
- `register_mcp_server` — ingest an upstream MCP server's tools (extra: mcp).
- `ToolCatalog.turn` / `current_turn_id`: mark one user request as one turn
  so everything inside carries its `turn_id` (ADR-0026).
- `RuntimeEvents` / `RuntimeCatalog` — subscribe to runtime facts and snapshot
  executor-free tool/skill state (ADR-0020).
- `ratel(platform=...)` / `PlatformOptions` — turn on the Ratel Platform for one core: runtime
  events, catalog snapshots, Platform definitions, intent graph sync and the Tool
  Picker, plus the Platform API on `Ratel.platform`. The `ratel_ai.platform` package
  loads only when `platform` is set.
- `experimental_define_experiment` / `Experiment` — experimental retrieval
  experiments: a deterministic arm per unit, observed through OpenTelemetry and
  `Ratel.events`.

The facts/grounding surface (`FactCatalog` / `Fact`, the push-path grounding
analogue: constant content injected into the context, gated by the pure
`grounding` freshness planner) is **experimental** and lives in the opt-in
`ratel_ai.experimental` namespace, not here — it may change without a major
version bump.
"""

import importlib
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    # The names the package root exports. At run time each loads from its module on first
    # access (`__getattr__` below), so `import ratel_ai` and `import ratel_ai.tools` load no
    # native code: only the engine modules (catalog, registries, ...) do.
    from ._custom_ranking import (
        RankCandidate,
        RankCandidateKind,
        RankedId,
        RankFn,
        RetrieverPlugin,
        define_plugin,
    )
    from ._native import SearchHit, SkillHit
    from .capabilities import (
        INVOKE_TOOL_ID,
        SEARCH_CAPABILITIES_ID,
        OnUnauthorized,
        UpstreamServerInfo,
        format_upstream_line,
        invoke_tool_tool,
        search_capabilities_tool,
    )
    from .catalog import (
        AdaptiveRankingStatus,
        BaselineTurn,
        EmbeddingModelConfig,
        EmbeddingSpec,
        EndpointEmbeddingConfig,
        ExecutableTool,
        Executor,
        HuggingFaceEmbeddingConfig,
        IntentGraph,
        LocalEmbeddingConfig,
        OllamaEmbeddingConfig,
        OriginFilterOption,
        ProvenanceOption,
        RerankerConfig,
        SearchMethod,
        SearchOrigin,
        Tool,
        ToolCatalog,
        ToolRegistry,
        TraceSinkConfig,
    )

    # Deprecated pre-0.2.0 surface (see compat.py) — kept so `ratel-ai==0.1.x`
    # callers keep working after upgrading to 0.2.0. Slated for removal (RAT-250).
    from .compat import SEARCH_TOOLS_ID, search_tools_tool
    from .embedding_artifact import (
        ExperimentalEmbeddingArtifact,
        experimental_build_embedding_artifact,
    )
    from .exceptions import (
        ArtifactError,
        ArtifactWarmError,
        DimensionMismatchError,
        EmbedderError,
        IncompatibleMergeError,
        RetrieverError,
    )
    from .experiment import (
        Experiment,
        ExperimentArmOutcome,
        ExperimentArmRole,
        ExperimentConfig,
        ExperimentEvaluationReference,
        ExperimentRankedItem,
        ExperimentSelection,
        ExperimentSplit,
        experimental_define_experiment,
    )
    from .intent_graph_storage import (
        IntentGraphStorage,
        LocalFileIntentGraphStorage,
        S3IntentGraphStorage,
        S3IntentGraphStorageCredentials,
        S3Request,
        S3Response,
        S3Transport,
        StaleIntentGraphError,
    )
    from .mcp import McpServerHandle, McpToolsListError, register_mcp_server
    from .platform.ratel_platform import (
        PlatformEventsOptions,
        PlatformIntentGraphOptions,
        PlatformOptions,
        RatelPlatformRuntime,
    )
    from .ratel import Ratel, RatelEventsOptions, ToolCollection, ratel
    from .runtime_events import (
        OPTIONAL_ENVELOPE_FIELDS,
        RUNTIME_EVENT_MAX_HITS,
        RUNTIME_EVENT_MAX_PAYLOAD_BYTES,
        RUNTIME_EVENT_MAX_QUERY_BYTES,
        RUNTIME_EVENT_TYPES,
        RuntimeCatalog,
        RuntimeEvent,
        RuntimeEventHandler,
        RuntimeEvents,
        RuntimeEventSubscription,
    )
    from .skill_catalog import PendingReplace, ReplaceOutcome, Skill, SkillCatalog, SkillRegistry
    from .skill_tools import GET_SKILL_CONTENT_ID, get_skill_content_tool

    # OpenTelemetry export of the ratel.*/gen_ai.* funnel (ADR-0007). The SDK always
    # emits spans to the active OTel provider (a no-op until one is wired);
    # configure_telemetry is optional sugar that installs a Ratel-owned OTLP exporter
    # (needs the [otlp] extra).
    from .telemetry import configure_telemetry
    from .turns import TURN_USER_MESSAGE_MAX_BYTES, Turn, current_turn_id

# Each exported name and the module that defines it, loaded on first access.
_LAZY: dict[str, str] = {
    "AdaptiveRankingStatus": "catalog",
    "ArtifactError": "exceptions",
    "ArtifactWarmError": "exceptions",
    "BaselineTurn": "catalog",
    "DimensionMismatchError": "exceptions",
    "EmbedderError": "exceptions",
    "EmbeddingModelConfig": "catalog",
    "EmbeddingSpec": "catalog",
    "EndpointEmbeddingConfig": "catalog",
    "ExecutableTool": "catalog",
    "Executor": "catalog",
    "Experiment": "experiment",
    "ExperimentArmOutcome": "experiment",
    "ExperimentArmRole": "experiment",
    "ExperimentConfig": "experiment",
    "ExperimentEvaluationReference": "experiment",
    "ExperimentRankedItem": "experiment",
    "ExperimentSelection": "experiment",
    "ExperimentSplit": "experiment",
    "ExperimentalEmbeddingArtifact": "embedding_artifact",
    "GET_SKILL_CONTENT_ID": "skill_tools",
    "HuggingFaceEmbeddingConfig": "catalog",
    "INVOKE_TOOL_ID": "capabilities",
    "IncompatibleMergeError": "exceptions",
    "IntentGraph": "catalog",
    "IntentGraphStorage": "intent_graph_storage",
    "LocalEmbeddingConfig": "catalog",
    "LocalFileIntentGraphStorage": "intent_graph_storage",
    "McpServerHandle": "mcp",
    "McpToolsListError": "mcp",
    "OPTIONAL_ENVELOPE_FIELDS": "runtime_events",
    "OllamaEmbeddingConfig": "catalog",
    "OnUnauthorized": "capabilities",
    "OriginFilterOption": "catalog",
    "PendingReplace": "skill_catalog",
    "ProvenanceOption": "catalog",
    "RUNTIME_EVENT_MAX_HITS": "runtime_events",
    "RUNTIME_EVENT_MAX_PAYLOAD_BYTES": "runtime_events",
    "RUNTIME_EVENT_MAX_QUERY_BYTES": "runtime_events",
    "RUNTIME_EVENT_TYPES": "runtime_events",
    "RankCandidate": "_custom_ranking",
    "RankCandidateKind": "_custom_ranking",
    "RankFn": "_custom_ranking",
    "RankedId": "_custom_ranking",
    "Ratel": "ratel",
    "RatelEventsOptions": "ratel",
    "ReplaceOutcome": "skill_catalog",
    "RerankerConfig": "catalog",
    "RetrieverError": "exceptions",
    "RetrieverPlugin": "_custom_ranking",
    "RuntimeCatalog": "runtime_events",
    "RuntimeEvent": "runtime_events",
    "RuntimeEventHandler": "runtime_events",
    "RuntimeEventSubscription": "runtime_events",
    "RuntimeEvents": "runtime_events",
    "S3IntentGraphStorage": "intent_graph_storage",
    "S3IntentGraphStorageCredentials": "intent_graph_storage",
    "S3Request": "intent_graph_storage",
    "S3Response": "intent_graph_storage",
    "S3Transport": "intent_graph_storage",
    "SEARCH_CAPABILITIES_ID": "capabilities",
    "SEARCH_TOOLS_ID": "compat",
    "SearchHit": "_native",
    "SearchMethod": "catalog",
    "SearchOrigin": "catalog",
    "Skill": "skill_catalog",
    "SkillCatalog": "skill_catalog",
    "SkillHit": "_native",
    "SkillRegistry": "skill_catalog",
    "StaleIntentGraphError": "intent_graph_storage",
    "TURN_USER_MESSAGE_MAX_BYTES": "turns",
    "Tool": "catalog",
    "ToolCatalog": "catalog",
    "ToolCollection": "ratel",
    "ToolRegistry": "catalog",
    "TraceSinkConfig": "catalog",
    "Turn": "turns",
    "UpstreamServerInfo": "capabilities",
    "configure_telemetry": "telemetry",
    "current_turn_id": "turns",
    "define_plugin": "_custom_ranking",
    "experimental_build_embedding_artifact": "embedding_artifact",
    "experimental_define_experiment": "experiment",
    "format_upstream_line": "capabilities",
    "get_skill_content_tool": "skill_tools",
    "invoke_tool_tool": "capabilities",
    "ratel": "ratel",
    "register_mcp_server": "mcp",
    "search_capabilities_tool": "capabilities",
    "search_tools_tool": "compat",
}

# The `ratel(platform=...)` types live in `ratel_ai.platform`. They load on first access,
# so `import ratel_ai` never loads the Platform package.
_PLATFORM_EXPORTS = frozenset(
    {
        "PlatformEventsOptions",
        "PlatformIntentGraphOptions",
        "PlatformOptions",
        "RatelPlatformRuntime",
    }
)

__all__ = [
    "AdaptiveRankingStatus",
    "ArtifactError",
    "ArtifactWarmError",
    "Experiment",
    "ExperimentArmOutcome",
    "ExperimentArmRole",
    "ExperimentConfig",
    "ExperimentEvaluationReference",
    "ExperimentRankedItem",
    "ExperimentSelection",
    "ExperimentSplit",
    "ExperimentalEmbeddingArtifact",
    "IntentGraph",
    "IncompatibleMergeError",
    "GET_SKILL_CONTENT_ID",
    "INVOKE_TOOL_ID",
    "SEARCH_CAPABILITIES_ID",
    "SEARCH_TOOLS_ID",
    "DimensionMismatchError",
    "EmbedderError",
    "EmbeddingModelConfig",
    "EmbeddingSpec",
    "EndpointEmbeddingConfig",
    "ExecutableTool",
    "Executor",
    "IntentGraphStorage",
    "LocalFileIntentGraphStorage",
    "S3IntentGraphStorage",
    "S3IntentGraphStorageCredentials",
    "HuggingFaceEmbeddingConfig",
    "LocalEmbeddingConfig",
    "McpServerHandle",
    "McpToolsListError",
    "OnUnauthorized",
    "OllamaEmbeddingConfig",
    "PendingReplace",
    "ReplaceOutcome",
    "RankCandidate",
    "RankCandidateKind",
    "RankedId",
    "RankFn",
    "Ratel",
    "RatelEventsOptions",
    "RerankerConfig",
    "RetrieverError",
    "RetrieverPlugin",
    "RuntimeCatalog",
    "RuntimeEvent",
    "RuntimeEventHandler",
    "RuntimeEventSubscription",
    "RuntimeEvents",
    "OPTIONAL_ENVELOPE_FIELDS",
    "RUNTIME_EVENT_MAX_HITS",
    "RUNTIME_EVENT_MAX_PAYLOAD_BYTES",
    "RUNTIME_EVENT_MAX_QUERY_BYTES",
    "RUNTIME_EVENT_TYPES",
    "S3Request",
    "S3Response",
    "S3Transport",
    "SearchHit",
    "OriginFilterOption",
    "ProvenanceOption",
    "SearchMethod",
    "SearchOrigin",
    "Skill",
    "SkillCatalog",
    "SkillHit",
    "SkillRegistry",
    "StaleIntentGraphError",
    "Tool",
    "BaselineTurn",
    "PlatformEventsOptions",
    "PlatformIntentGraphOptions",
    "PlatformOptions",
    "RatelPlatformRuntime",
    "ToolCatalog",
    "ToolCollection",
    "ToolRegistry",
    "TraceSinkConfig",
    "Turn",
    "TURN_USER_MESSAGE_MAX_BYTES",
    "UpstreamServerInfo",
    "configure_telemetry",
    "current_turn_id",
    "experimental_build_embedding_artifact",
    "experimental_define_experiment",
    "define_plugin",
    "format_upstream_line",
    "get_skill_content_tool",
    "invoke_tool_tool",
    "ratel",
    "register_mcp_server",
    "search_capabilities_tool",
    "search_tools_tool",
]


def __getattr__(name: str) -> Any:
    """Load an export from its module on first access (PEP 562), then keep it on the package."""
    if name in _PLATFORM_EXPORTS:
        from .platform import ratel_platform

        return getattr(ratel_platform, name)
    module = _LAZY.get(name)
    if module is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(importlib.import_module(f".{module}", __name__), name)
    globals()[name] = value
    return value


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
