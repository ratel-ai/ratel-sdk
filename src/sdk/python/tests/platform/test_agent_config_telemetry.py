"""Each prompt read records a ``ratel.prompt.read`` span (runtime/agent-config.telemetry.test.ts).

The span names the prompt, the version served and its source, so Ratel Platform knows the
prompt version of each run. It never holds the prompt text or the variables.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from types import SimpleNamespace
from typing import Any

import pytest

pytest.importorskip("opentelemetry.sdk")

from opentelemetry.sdk.trace import ReadableSpan, TracerProvider  # noqa: E402
from opentelemetry.sdk.trace.export import SimpleSpanProcessor  # noqa: E402
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (  # noqa: E402
    InMemorySpanExporter,
)

from ratel_ai.platform.runtime import (  # noqa: E402
    AgentConfigNotFoundError,
    ExperimentalAgentConfig,
    experimental_create_agent_config,
    prompt_telemetry,  # noqa: E402
)
from ratel_ai.platform.testing import ManualClock, MockPlatform  # noqa: E402

MOCK_BASE_URL = "https://mock.test/api/v1"

# OpenTelemetry sets the global provider once per process, and other test modules own it: the
# SDK's tracer comes from this module's own provider instead.
_EXPORTER = InMemorySpanExporter()
_PROVIDER = TracerProvider()
_PROVIDER.add_span_processor(SimpleSpanProcessor(_EXPORTER))


@pytest.fixture
def exporter(monkeypatch: pytest.MonkeyPatch) -> Iterator[InMemorySpanExporter]:
    monkeypatch.setattr(
        prompt_telemetry, "_otel_trace", SimpleNamespace(get_tracer=_PROVIDER.get_tracer)
    )
    _EXPORTER.clear()
    yield _EXPORTER
    _EXPORTER.clear()


@pytest.fixture
async def configs() -> AsyncIterator[list[ExperimentalAgentConfig]]:
    made: list[ExperimentalAgentConfig] = []
    yield made
    for config in made:
        await config.close()


async def _published(
    configs: list[ExperimentalAgentConfig], *prompts: dict[str, Any]
) -> ExperimentalAgentConfig:
    mock = MockPlatform()
    for prompt in prompts:
        mock.seed_prompt(prompt)  # type: ignore[arg-type]
    config = experimental_create_agent_config(
        api_key=mock.api_key,
        base_url=MOCK_BASE_URL,
        transport=mock,
        sleep=ManualClock().sleep,
        on_error=lambda _error: None,
    )
    configs.append(config)
    await config.ready()
    return config


def _reads(exporter: InMemorySpanExporter) -> list[ReadableSpan]:
    return [span for span in exporter.get_finished_spans() if span.name == "ratel.prompt.read"]


async def test_records_the_name_version_and_platform_source(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(
        configs, {"name": "support-agent", "text": "Help {{customer}}.", "version": 3}
    )

    config.prompts.get("support-agent", variables={"customer": "Ada"})

    [read] = _reads(exporter)
    assert dict(read.attributes or {}) == {
        "ratel.prompt.name": "support-agent",
        "ratel.prompt.version": "3",
        "ratel.prompt.source": "platform",
    }


async def test_records_fallback_without_a_version(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(configs)

    config.prompts.get("support-agent", fallback="You help customers.")

    [read] = _reads(exporter)
    assert dict(read.attributes or {}) == {
        "ratel.prompt.name": "support-agent",
        "ratel.prompt.source": "fallback",
    }


async def test_never_records_the_text_or_the_variables(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(
        configs, {"name": "support-agent", "text": "Secret {{customer}}", "version": 1}
    )

    config.prompts.get("support-agent", variables={"customer": "Ada"})

    values = repr([dict(span.attributes or {}) for span in _reads(exporter)])
    assert "Secret" not in values
    assert "Ada" not in values


async def test_is_a_root_span_when_no_span_is_active(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(configs, {"name": "support-agent", "text": "Hi", "version": 2})

    config.prompts.get("support-agent")

    [read] = _reads(exporter)
    assert read.parent is None


async def test_is_a_child_of_the_active_span_and_leaves_it_as_it_is(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(configs, {"name": "support-agent", "text": "Hi", "version": 2})

    with _PROVIDER.get_tracer("host").start_as_current_span("agent.run") as run:
        config.prompts.get("support-agent")

    [read] = _reads(exporter)
    assert read.context is not None and read.parent is not None
    assert read.context.trace_id == run.get_span_context().trace_id
    assert read.parent.span_id == run.get_span_context().span_id
    [finished_run] = [s for s in exporter.get_finished_spans() if s.name == "agent.run"]
    assert dict(finished_run.attributes or {}) == {}


async def test_records_one_span_per_read_when_a_run_reads_two_prompts(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(
        configs,
        {"name": "planner", "text": "Plan.", "version": 4},
        {"name": "writer", "text": "Write.", "version": 7},
    )

    with _PROVIDER.get_tracer("host").start_as_current_span("agent.run"):
        config.prompts.get("planner")
        config.prompts.get("writer")
        config.prompts.get("critic", fallback="Criticize.")

    assert [dict(span.attributes or {}) for span in _reads(exporter)] == [
        {
            "ratel.prompt.name": "planner",
            "ratel.prompt.version": "4",
            "ratel.prompt.source": "platform",
        },
        {
            "ratel.prompt.name": "writer",
            "ratel.prompt.version": "7",
            "ratel.prompt.source": "platform",
        },
        {"ratel.prompt.name": "critic", "ratel.prompt.source": "fallback"},
    ]


async def test_records_no_span_for_a_read_that_raises(
    exporter: InMemorySpanExporter, configs: list[ExperimentalAgentConfig]
) -> None:
    config = await _published(configs)

    with pytest.raises(AgentConfigNotFoundError):
        config.prompts.get("support-agent")

    assert _reads(exporter) == []
