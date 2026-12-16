"""The record of each managed prompt read (the port of ``prompt-telemetry.ts``).

Each read emits a ``ratel.prompt.read`` span with the prompt's name, the version served and its
source, so Ratel Platform knows which prompt version each run used. The span is a child of the
current context, so it lands in the trace of the run that read the prompt (a root span when no
span is active). The SDK never writes these attributes on the current span: that span may be
the host's, and a ``ratel.*`` attribute opts a span into the export to Ratel; a run that reads
several prompts would also make them collide there. The prompt text and the variables are
never recorded. Without OpenTelemetry installed, a read records nothing.
"""

from __future__ import annotations

from typing import Literal

import ratel_ai_telemetry as _vocabulary

try:
    from opentelemetry import trace as _otel_trace
    from opentelemetry.trace import SpanKind

    _ENABLED = True
except ModuleNotFoundError:
    _ENABLED = False

# Compatibility with telemetry helpers released before the prompt read vocabulary; the SDK and
# the helper ship on separate trains.
RATEL_PROMPT_READ: str = getattr(_vocabulary, "RATEL_PROMPT_READ", "ratel.prompt.read")
RATEL_PROMPT_NAME: str = getattr(_vocabulary, "RATEL_PROMPT_NAME", "ratel.prompt.name")
RATEL_PROMPT_VERSION: str = getattr(_vocabulary, "RATEL_PROMPT_VERSION", "ratel.prompt.version")
RATEL_PROMPT_SOURCE: str = getattr(_vocabulary, "RATEL_PROMPT_SOURCE", "ratel.prompt.source")

_TRACER_NAME = "ratel-ai"


def record_prompt_read(
    name: str, version: int | None, source: Literal["platform", "fallback"]
) -> None:
    """Record one prompt read. Never raises: telemetry stays fail-open."""
    if not _ENABLED:
        return
    try:
        attributes: dict[str, str] = {RATEL_PROMPT_NAME: name}
        if version is not None:
            attributes[RATEL_PROMPT_VERSION] = str(version)
        attributes[RATEL_PROMPT_SOURCE] = source
        span = _otel_trace.get_tracer(_TRACER_NAME).start_span(
            RATEL_PROMPT_READ, kind=SpanKind.INTERNAL, attributes=attributes
        )
        span.end()
    except Exception:  # noqa: BLE001 - telemetry never breaks a prompt read
        pass
