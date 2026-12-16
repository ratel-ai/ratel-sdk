"""The published prompts and models as one agent reads them (the port of ``agent-config.ts``).

Experimental preview (protocol/agent-config/v1). One fetch at start, a conditional
GET on a timer, and synchronous reads from the last good copy. The caller's
fallbacks serve each read the platform cannot, so the agent works while the
platform is unreachable.

The fetches run on an asyncio event loop. Made inside a running loop, the handle
starts at once; made before the loop runs, it starts on the first awaited call
(``ready()`` or ``refresh()``). Reads never wait and never send a request.
"""

from __future__ import annotations

import asyncio
import contextlib
import warnings
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Callable, Literal, TypedDict

from ..agent_config import AgentConfigClient
from ..config import resolve_platform_config
from ..errors import PlatformError
from ..prompt_template import prompt_variables, render_prompt
from ..transport import PlatformHttpClient, PlatformTransport
from ..types import (
    AgentConfigFresh,
    AgentConfigModel,
    AgentConfigPrompt,
    AgentConfigSettingValue,
)
from .prompt_telemetry import record_prompt_read
from .retry import BackgroundTasks, Sleep, non_negative, start_timer

__all__ = [
    "AgentConfigNotFoundError",
    "ExperimentalAgentConfig",
    "ExperimentalAgentConfigOptions",
    "ExperimentalAgentConfigSource",
    "ExperimentalAgentConfigStatus",
    "ExperimentalModel",
    "ExperimentalModelFallback",
    "ExperimentalModels",
    "ExperimentalPrompt",
    "ExperimentalPrompts",
    "experimental_create_agent_config",
]

_DEFAULT_POLL_INTERVAL_MS = 300_000.0
_MIN_POLL_INTERVAL_MS = 15_000.0
#: The first retry after a failure; each next one waits twice as long, up to the interval.
_FIRST_RETRY_MS = 15_000.0

#: ``pending``: the first fetch has not ended. ``ok``: the last fetch answered 200 or 304.
#: ``error``: the last fetch failed; the last good copy stays in use. ``disabled``: the
#: platform answered 404 (the feature is off for the project). ``off``:
#: ``experimental_agent_config`` is not set. ``closed``: `close()` ran.
ExperimentalAgentConfigStatus = Literal["pending", "ok", "error", "disabled", "off", "closed"]

#: Where a read came from: the published copy, or the caller's fallback.
ExperimentalAgentConfigSource = Literal["platform", "fallback"]

#: Called with the first failed fetch of each run of failures.
ErrorHandler = Callable[[PlatformError], None]


class ExperimentalAgentConfigOptions(TypedDict, total=False):
    """The ``experimental_agent_config`` option of ``ratel(platform=...)``.

    Attributes:
        poll_interval_ms: How often to check for a change, with a conditional GET.
            Default 300000 (5 minutes), minimum 15000.
        on_error: Called with the first failed fetch of each run of failures (a 404
            included). Default: one `RuntimeWarning`. A fetch never raises.
        sleep: The timer, in seconds. Defaults to `asyncio.sleep`.
    """

    poll_interval_ms: float
    on_error: ErrorHandler
    sleep: Sleep


class _ModelFallbackRequired(TypedDict):
    provider: str
    model: str


class ExperimentalModelFallback(_ModelFallbackRequired, total=False):
    """The model to use when the platform has no published copy. Never a key.

    Attributes:
        provider: A provider id such as ``anthropic`` or ``openai``.
        model: The model id of the provider.
        settings: The settings of the model call. Default ``{}``.
    """

    settings: Mapping[str, AgentConfigSettingValue]


@dataclass(frozen=True)
class ExperimentalPrompt:
    """A prompt with its variables filled.

    Attributes:
        name: The name asked for.
        text: The text with each variable that has a value replaced by it.
        variables: The variables of the prompt, each one time, in first-appearance order.
        missing: The variables that had no value: they stay as written in ``text``.
        version: The version of the published copy, or `None` for the fallback.
        source: ``"platform"`` for the published copy, ``"fallback"`` for the caller's.
    """

    name: str
    text: str
    variables: tuple[str, ...]
    missing: tuple[str, ...]
    version: int | None
    source: ExperimentalAgentConfigSource


@dataclass(frozen=True)
class ExperimentalModel:
    """A model setting. Build the model client with your own key from ``provider`` and ``model``.

    Attributes:
        name: The name asked for.
        provider: A provider id such as ``anthropic`` or ``openai``.
        model: The model id of the provider.
        settings: The published settings as a whole (never merged with the
            fallback's), or the fallback's. A copy.
        version: The version of the published copy, or `None` for the fallback.
        source: ``"platform"`` for the published copy, ``"fallback"`` for the caller's.
    """

    name: str
    provider: str
    model: str
    settings: dict[str, AgentConfigSettingValue]
    version: int | None
    source: ExperimentalAgentConfigSource


class AgentConfigNotFoundError(LookupError):
    """No published prompt or model of that name, and the caller gave no fallback.

    Attributes:
        kind: ``"prompt"`` or ``"model"``.
        item_name: The name asked for.
    """

    def __init__(
        self,
        kind: Literal["prompt", "model"],
        item_name: str,
        status: ExperimentalAgentConfigStatus,
    ) -> None:
        """Create the error."""
        super().__init__(
            f'ratel: no {kind} "{item_name}" is published on Ratel Platform and no fallback '
            f"was given (agent config: {status})"
        )
        self.kind = kind
        self.item_name = item_name


@dataclass(frozen=True)
class _Copy:
    """The copy in use: the body and the ETag it came with."""

    etag: str | None
    config_version: str
    prompts: Mapping[str, AgentConfigPrompt]
    models: Mapping[str, AgentConfigModel]


@dataclass(frozen=True)
class _Settings:
    client: AgentConfigClient
    poll_interval_ms: float
    on_error: ErrorHandler | None
    sleep: Sleep


class ExperimentalPrompts:
    """The prompts of `ExperimentalAgentConfig`."""

    def __init__(self, owner: ExperimentalAgentConfig) -> None:
        """Create the reader. `ExperimentalAgentConfig` makes it."""
        self._owner = owner

    def get(
        self,
        name: str,
        *,
        variables: Mapping[str, str] | None = None,
        fallback: str | None = None,
    ) -> ExperimentalPrompt:
        """Return the published prompt ``name`` rendered, else ``fallback`` rendered.

        Synchronous: it reads the cached copy and sends no request. Each read records a
        ``ratel.prompt.read`` span (name, version, source; never the text) in the current trace.

        Args:
            name: The name of the prompt.
            variables: The value of each ``{{name}}`` variable, used as it is.
            fallback: The prompt text to render when the platform has no copy.

        Returns:
            The rendered prompt.

        Raises:
            AgentConfigNotFoundError: No published copy and no ``fallback``.
        """
        copy = self._owner._copy
        published = copy.prompts.get(name) if copy is not None else None
        template = published["text"] if published is not None else fallback
        if template is None:
            raise AgentConfigNotFoundError("prompt", name, self._owner.status)
        rendered = render_prompt(template, variables or {})
        prompt = ExperimentalPrompt(
            name=name,
            text=rendered.text,
            variables=tuple(prompt_variables(template)),
            missing=rendered.missing,
            version=published["version"] if published is not None else None,
            source="platform" if published is not None else "fallback",
        )
        record_prompt_read(prompt.name, prompt.version, prompt.source)
        return prompt

    def list(self) -> list[AgentConfigPrompt]:
        """Return copies of the published prompts, not rendered. Empty before the first fetch."""
        copy = self._owner._copy
        if copy is None:
            return []
        return [{**p, "variables": list(p["variables"])} for p in copy.prompts.values()]


class ExperimentalModels:
    """The models of `ExperimentalAgentConfig`."""

    def __init__(self, owner: ExperimentalAgentConfig) -> None:
        """Create the reader. `ExperimentalAgentConfig` makes it."""
        self._owner = owner

    def get(
        self, name: str, *, fallback: ExperimentalModelFallback | None = None
    ) -> ExperimentalModel:
        """Return the published model ``name``, else ``fallback``.

        Synchronous: it reads the cached copy and sends no request.

        Args:
            name: The name of the model setting.
            fallback: The model to use when the platform has no copy.

        Returns:
            The model setting.

        Raises:
            AgentConfigNotFoundError: No published copy and no ``fallback``.
        """
        copy = self._owner._copy
        published = copy.models.get(name) if copy is not None else None
        if published is not None:
            return ExperimentalModel(
                name=name,
                provider=published["provider"],
                model=published["model"],
                settings=dict(published["settings"]),
                version=published["version"],
                source="platform",
            )
        if fallback is None:
            raise AgentConfigNotFoundError("model", name, self._owner.status)
        return ExperimentalModel(
            name=name,
            provider=fallback["provider"],
            model=fallback["model"],
            settings=dict(fallback.get("settings", {})),
            version=None,
            source="fallback",
        )

    def list(self) -> list[AgentConfigModel]:
        """Return copies of the published models. Empty before the first fetch."""
        copy = self._owner._copy
        if copy is None:
            return []
        return [{**m, "settings": dict(m["settings"])} for m in copy.models.values()]


class ExperimentalAgentConfig:
    """Experimental. The prompts and models of the project, read from a local copy.

    Attributes:
        prompts: Read a prompt by name, rendered with its variables.
        models: Read a model setting by name.
    """

    def __init__(self, settings: _Settings | None) -> None:
        """Create the handle. Use `experimental_create_agent_config` or ``ratel(platform=...)``."""
        self.prompts = ExperimentalPrompts(self)
        self.models = ExperimentalModels(self)
        self._settings = settings
        self._copy: _Copy | None = None
        self._status: ExperimentalAgentConfigStatus = "pending" if settings else "off"
        self._failures = 0
        self._reported = False
        self._tasks = BackgroundTasks()
        self._timer: asyncio.Task[None] | None = None
        self._in_flight: asyncio.Task[bool] | None = None
        self._first: asyncio.Task[bool] | None = None
        self._started = False

    @property
    def status(self) -> ExperimentalAgentConfigStatus:
        """Where the copy stands: see `ExperimentalAgentConfigStatus`."""
        return self._status

    @property
    def config_version(self) -> str | None:
        """The config version of the copy in use, or `None` when there is none."""
        return self._copy.config_version if self._copy is not None else None

    async def ready(self) -> None:
        """Wait until the first fetch ended, with success or not. Never raises.

        Before the loop ran, this call also starts the fetches.
        """
        self._start()
        if self._first is not None:
            with contextlib.suppress(Exception):
                await asyncio.shield(self._first)

    async def refresh(self) -> bool:
        """Fetch now. Overlapping calls share one request. Never raises.

        Returns:
            `True` when the copy in use changed.
        """
        self._start()
        task = self._trigger()
        if task is None:
            return False
        try:
            return await asyncio.shield(task)
        except Exception:
            return False

    async def close(self) -> None:
        """Stop the timer. Idempotent. Reads keep the last copy."""
        if self._status == "off":
            return
        self._status = "closed"
        self._clear_timer()

    def _start(self) -> None:
        """Start the first fetch on the running loop. Only the first call has an effect."""
        if self._started or self._settings is None:
            return
        self._started = True
        self._first = self._trigger()

    def _trigger(self) -> asyncio.Task[bool] | None:
        if self._status in ("closed", "off"):
            return None
        if self._in_flight is None:
            self._in_flight = asyncio.get_running_loop().create_task(self._run())
        return self._in_flight

    async def _run(self) -> bool:
        try:
            changed = await self._fetch_once()
        finally:
            self._in_flight = None
        # Not on cancellation (the loop shuts down): no new timer then.
        self._schedule()
        return changed

    async def _fetch_once(self) -> bool:
        settings = self._require()
        etag = self._copy.etag if self._copy is not None else None
        try:
            result = await settings.client.get(if_none_match=etag)
        except Exception as error:
            if self._status == "closed":
                return False
            return self._failed(_as_platform_error(error))
        if self._status == "closed":
            return False
        self._failures = 0
        self._reported = False
        self._status = "ok"
        if not isinstance(result, AgentConfigFresh):
            return False
        self._copy = _Copy(
            etag=result.etag,
            config_version=result.body["configVersion"],
            prompts={prompt["name"]: prompt for prompt in result.body["prompts"]},
            models={model["name"]: model for model in result.body["models"]},
        )
        return True

    def _failed(self, error: PlatformError) -> bool:
        self._report(error)
        if error.status == 404:
            # The feature is off for the project: as when nothing is published.
            self._failures = 0
            self._status = "disabled"
            held = self._copy is not None
            self._copy = None
            return held
        self._failures += 1
        self._status = "error"
        return False

    def _schedule(self) -> None:
        if self._status in ("closed", "off"):
            return
        self._clear_timer()
        settings = self._require()
        delay_ms = settings.poll_interval_ms
        if self._status == "error":
            delay_ms = min(delay_ms, _FIRST_RETRY_MS * 2 ** (self._failures - 1))
        self._timer = start_timer(delay_ms, self._on_timer, settings.sleep, self._tasks)

    def _on_timer(self) -> None:
        self._timer = None
        self._trigger()

    def _clear_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _report(self, error: PlatformError) -> None:
        if self._reported:
            return
        self._reported = True
        on_error = self._require().on_error
        with contextlib.suppress(Exception):
            # Observability stays fail-open.
            if on_error is not None:
                on_error(error)
            else:
                warnings.warn(
                    f"[ratel-platform] agent config: {error} — the last good copy and the "
                    "fallbacks stay in use",
                    RuntimeWarning,
                    stacklevel=2,
                )

    def _require(self) -> _Settings:
        if self._settings is None:
            raise RuntimeError("the agent config is off")
        return self._settings


def experimental_create_agent_config(
    *,
    api_key: str | None = None,
    base_url: str | None = None,
    timeout: float | None = None,
    transport: PlatformTransport | None = None,
    poll_interval_ms: float | None = None,
    on_error: ErrorHandler | None = None,
    sleep: Sleep | None = None,
) -> ExperimentalAgentConfig:
    """Start reading the agent config of the project.

    ``ratel(platform={"experimental_agent_config": ...})`` calls it; call it yourself
    for a runtime that ``ratel()`` does not create. Inside a running loop the first
    fetch starts at once; otherwise it starts on the first awaited call.

    Args:
        api_key: Project API key. Defaults to ``RATEL_API_KEY``.
        base_url: API root, including ``/api/v1``. Defaults to ``RATEL_BASE_URL``,
            then production.
        timeout: Per-request timeout in seconds. Default 30.
        transport: The HTTP transport. Defaults to `UrllibTransport`.
        poll_interval_ms: How often to check for a change. Default 300000 ms
            (5 minutes), minimum 15000 ms.
        on_error: Called with the first failed fetch of each run of failures.
            Default: one `RuntimeWarning`.
        sleep: The timer, in seconds. Defaults to `asyncio.sleep`.

    Returns:
        The `ExperimentalAgentConfig` handle.
    """
    config = resolve_platform_config(api_key=api_key, base_url=base_url, timeout=timeout)
    handle = ExperimentalAgentConfig(
        _Settings(
            client=AgentConfigClient(PlatformHttpClient(config, transport=transport)),
            poll_interval_ms=max(
                non_negative(poll_interval_ms, _DEFAULT_POLL_INTERVAL_MS), _MIN_POLL_INTERVAL_MS
            ),
            on_error=on_error,
            sleep=sleep if sleep is not None else asyncio.sleep,
        )
    )
    with contextlib.suppress(RuntimeError):
        asyncio.get_running_loop()
        handle._start()
    return handle


def off_agent_config() -> ExperimentalAgentConfig:
    """The handle when ``experimental_agent_config`` is off: no request, fallbacks only."""
    return ExperimentalAgentConfig(None)


def _as_platform_error(error: Exception) -> PlatformError:
    if isinstance(error, PlatformError):
        return error
    return PlatformError(
        f"Ratel Platform request failed: {error}", status=None, code="network_error"
    )
