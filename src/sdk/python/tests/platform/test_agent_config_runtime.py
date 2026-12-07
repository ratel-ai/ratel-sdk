"""experimental_create_agent_config(): the cached prompts and models (runtime/agent-config.test.ts).

The platform is a `MockPlatform`; `ManualClock` moves the poll timer, so no test waits.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import pytest

from ratel_ai.platform import PlatformError, TransportResponse
from ratel_ai.platform.runtime import (
    AgentConfigNotFoundError,
    ExperimentalAgentConfig,
    ExperimentalModel,
    ExperimentalPrompt,
    experimental_create_agent_config,
)
from ratel_ai.platform.testing import ManualClock, MockPlatform, json_response

MOCK_BASE_URL = "https://mock.test/api/v1"
FIVE_MINUTES = 300.0


class Env:
    """A MockPlatform, a ManualClock, the reported errors and the configs to close."""

    def __init__(self) -> None:
        self.mock = MockPlatform()
        self.clock = ManualClock()
        self.errors: list[PlatformError] = []
        self.configs: list[ExperimentalAgentConfig] = []

    def create(self, **options: Any) -> ExperimentalAgentConfig:
        settings: dict[str, Any] = {
            "api_key": self.mock.api_key,
            "base_url": MOCK_BASE_URL,
            "transport": self.mock,
            "sleep": self.clock.sleep,
            "on_error": self.errors.append,
            **options,
        }
        config = experimental_create_agent_config(**settings)
        self.configs.append(config)
        return config

    def queue(self, *answers: int | TransportResponse | BaseException) -> None:
        self.mock.script_responses("GET", "/agent-config", *answers)

    def seed_support_agent(self, version: int = 3) -> None:
        self.mock.seed_prompt(
            {
                "name": "support-agent",
                "text": "You are the support agent for {{company}}. Help {{ customer }}.",
                "version": version,
            }
        )
        self.mock.seed_model(
            {
                "name": "support-agent",
                "provider": "anthropic",
                "model": "claude-opus-5-5",
                "settings": {"temperature": 0.2, "maxOutputTokens": 2048},
                "version": 2,
            }
        )

    @property
    def gets(self) -> list[str | None]:
        """The ``If-None-Match`` of each ``GET /agent-config``, in order."""
        return [
            request.headers.get("if-none-match")
            for request in self.mock.requests
            if request.url.endswith("/agent-config")
        ]


@pytest.fixture
async def env() -> AsyncIterator[Env]:
    environment = Env()
    yield environment
    for config in environment.configs:
        await config.close()


async def _loaded(env: Env, **options: Any) -> ExperimentalAgentConfig:
    env.seed_support_agent()
    config = env.create(**options)
    await config.ready()
    return config


# — the first fetch ————————————————————————————————————————————————————————————


async def test_fetches_at_once_and_ready_waits_for_the_first_fetch(env: Env) -> None:
    env.seed_support_agent()
    config = env.create()
    assert config.status == "pending"

    await config.ready()

    assert env.gets == [None]
    assert config.status == "ok"
    assert config.config_version is not None and len(config.config_version) == 64


async def test_serves_the_fallbacks_before_the_first_fetch_ended(env: Env) -> None:
    env.seed_support_agent()
    config = env.create()
    prompt = config.prompts.get("support-agent", fallback="Local.")
    assert (prompt.text, prompt.source) == ("Local.", "fallback")


async def test_ready_ends_and_keeps_the_fallbacks_when_the_platform_is_unreachable(
    env: Env,
) -> None:
    env.queue(ConnectionError("offline"))
    config = env.create()

    await config.ready()

    assert config.status == "error"
    assert config.config_version is None
    assert config.models.get(
        "x", fallback={"provider": "openai", "model": "gpt"}
    ) == ExperimentalModel(
        name="x", provider="openai", model="gpt", settings={}, version=None, source="fallback"
    )
    assert len(env.errors) == 1
    assert env.errors[0].code == "network_error"


async def test_warns_when_no_on_error_is_given(env: Env) -> None:
    env.queue(503)
    config = env.create(on_error=None)
    with pytest.warns(RuntimeWarning, match=r"\[ratel-platform\] agent config"):
        await config.ready()


async def test_starts_on_the_first_awaited_call_when_made_before_the_loop_ran() -> None:
    mock = MockPlatform()
    mock.seed_prompt({"name": "p", "text": "Hi."})
    config = _create_outside_a_loop(mock)
    assert config.status == "pending" and mock.requests == []

    await config.ready()

    assert config.prompts.get("p").source == "platform"
    await config.close()


def _create_outside_a_loop(mock: MockPlatform) -> ExperimentalAgentConfig:
    import threading

    made: list[ExperimentalAgentConfig] = []

    def build() -> None:
        made.append(
            experimental_create_agent_config(
                api_key=mock.api_key, base_url=MOCK_BASE_URL, transport=mock
            )
        )

    thread = threading.Thread(target=build)
    thread.start()
    thread.join()
    return made[0]


# — prompts.get ————————————————————————————————————————————————————————————————


async def test_prompt_renders_the_platform_copy_and_lists_the_missing_variables(
    env: Env,
) -> None:
    config = await _loaded(env)
    assert config.prompts.get(
        "support-agent", variables={"company": "Acme", "unused": "x"}, fallback="Local."
    ) == ExperimentalPrompt(
        name="support-agent",
        text="You are the support agent for Acme. Help {{ customer }}.",
        variables=("company", "customer"),
        missing=("customer",),
        version=3,
        source="platform",
    )


async def test_prompt_renders_the_fallback_by_the_same_rule(env: Env) -> None:
    config = await _loaded(env)
    assert config.prompts.get(
        "billing-agent",
        variables={"a": "{{b}}", "b": "$& $1 \\1"},
        fallback="{{a}} and {{b}} and {{c}}",
    ) == ExperimentalPrompt(
        name="billing-agent",
        text="{{b}} and $& $1 \\1 and {{c}}",
        variables=("a", "b", "c"),
        missing=("c",),
        version=None,
        source="fallback",
    )


async def test_an_empty_fallback_is_a_fallback(env: Env) -> None:
    config = env.create()
    await config.ready()
    assert config.prompts.get("x", fallback="").source == "fallback"


async def test_prompt_raises_not_found_without_a_copy_or_a_fallback(env: Env) -> None:
    config = env.create()
    await config.ready()
    with pytest.raises(AgentConfigNotFoundError) as caught:
        config.prompts.get("billing-agent")
    assert (caught.value.kind, caught.value.item_name) == ("prompt", "billing-agent")
    assert isinstance(caught.value, LookupError)


# — models.get —————————————————————————————————————————————————————————————————


async def test_model_serves_the_platform_copy_and_ignores_the_fallback(env: Env) -> None:
    config = await _loaded(env)
    model = config.models.get(
        "support-agent",
        fallback={"provider": "openai", "model": "gpt-5", "settings": {"temperature": 1}},
    )
    assert model == ExperimentalModel(
        name="support-agent",
        provider="anthropic",
        model="claude-opus-5-5",
        settings={"temperature": 0.2, "maxOutputTokens": 2048},
        version=2,
        source="platform",
    )


async def test_model_serves_the_fallback_with_its_settings(env: Env) -> None:
    config = env.create()
    await config.ready()
    model = config.models.get(
        "router", fallback={"provider": "openai", "model": "gpt-5", "settings": {"temperature": 1}}
    )
    assert (model.provider, model.model, model.settings, model.version, model.source) == (
        "openai",
        "gpt-5",
        {"temperature": 1},
        None,
        "fallback",
    )


async def test_model_raises_not_found_without_a_copy_or_a_fallback(env: Env) -> None:
    config = env.create()
    await config.ready()
    with pytest.raises(AgentConfigNotFoundError):
        config.models.get("router")


# — list() —————————————————————————————————————————————————————————————————————


async def test_list_gives_copies_of_the_published_items(env: Env) -> None:
    config = await _loaded(env)

    prompts = config.prompts.list()
    models = config.models.list()
    assert [(p["name"], p["version"], p["variables"]) for p in prompts] == [
        ("support-agent", 3, ["company", "customer"])
    ]
    assert [(m["name"], m["provider"], m["model"]) for m in models] == [
        ("support-agent", "anthropic", "claude-opus-5-5")
    ]

    prompts[0]["text"] = "changed"
    prompts[0]["variables"].append("x")
    models[0]["settings"]["temperature"] = 9
    assert config.prompts.get("support-agent").text.startswith("You are")
    assert config.models.get("support-agent").settings["temperature"] == 0.2


async def test_list_is_empty_before_the_first_fetch(env: Env) -> None:
    config = env.create()
    assert config.prompts.list() == [] and config.models.list() == []


# — the timer ——————————————————————————————————————————————————————————————————


async def test_checks_every_5_minutes_with_if_none_match_and_keeps_the_copy_on_304(
    env: Env,
) -> None:
    config = await _loaded(env)
    etag = f'"{config.config_version}"'

    await env.clock.advance(FIVE_MINUTES - 1)
    assert len(env.gets) == 1
    await env.clock.advance(1)

    assert env.gets == [None, etag]
    assert config.prompts.get("support-agent").version == 3
    assert config.status == "ok"


async def test_adopts_a_published_change_on_the_next_check(env: Env) -> None:
    config = await _loaded(env)
    before = config.config_version

    env.mock.seed_prompt({"name": "support-agent", "text": "New {{company}}.", "version": 4})
    assert config.prompts.get("support-agent").version == 3  # no request per read
    await env.clock.advance(FIVE_MINUTES)

    prompt = config.prompts.get("support-agent", variables={"company": "Acme"})
    assert (prompt.text, prompt.version) == ("New Acme.", 4)
    assert config.config_version != before


async def test_uses_poll_interval_ms_with_a_floor_of_15_s(env: Env) -> None:
    config = env.create(poll_interval_ms=1_000)
    await config.ready()

    await env.clock.advance(14.999)
    assert len(env.gets) == 1
    await env.clock.advance(0.001)
    assert len(env.gets) == 2


async def test_close_stops_the_timer_and_reads_keep_the_last_copy(env: Env) -> None:
    config = await _loaded(env)
    assert len(env.clock.pending) == 1

    await config.close()
    await env.clock.advance(0)
    assert env.clock.pending == []
    await env.clock.advance(FIVE_MINUTES * 3)

    assert len(env.gets) == 1
    assert config.status == "closed"
    assert config.prompts.get("support-agent").source == "platform"
    assert await config.refresh() is False


# — failures keep the last good copy ———————————————————————————————————————————


@pytest.mark.parametrize("status", [500, 503, 401, 403])
async def test_keeps_the_copy_on_a_refusal_then_retries_sooner(env: Env, status: int) -> None:
    config = await _loaded(env)
    env.queue(status, status)

    await env.clock.advance(FIVE_MINUTES)
    assert config.status == "error"
    assert config.prompts.get("support-agent").source == "platform"

    await env.clock.advance(15)  # the first retry
    assert len(env.gets) == 3
    assert [e.status for e in env.errors] == [status]  # one report for one run of failures

    await env.clock.advance(30)  # the second retry waits twice as long
    assert len(env.gets) == 4
    assert config.status == "ok"
    assert config.prompts.get("support-agent").version == 3


@pytest.mark.parametrize(
    "answer",
    [
        json_response({"configVersion": "x", "prompts": {}, "models": []}),
        TransportResponse(status=200, headers={}, body=b"<html>"),
    ],
    ids=["bad body", "not json"],
)
async def test_keeps_the_copy_on_a_body_it_cannot_read(env: Env, answer: TransportResponse) -> None:
    config = await _loaded(env)
    before = config.config_version
    env.queue(answer)

    assert await config.refresh() is False

    assert config.status == "error"
    assert config.config_version == before
    assert config.prompts.get("support-agent").version == 3
    assert env.errors[0].code == "server_error"


async def test_keeps_the_copy_when_the_network_fails(env: Env) -> None:
    config = await _loaded(env)
    env.queue(ConnectionError("offline"))
    await config.refresh()
    assert config.status == "error"
    assert config.models.get("support-agent").source == "platform"


# — 404: the feature is off for the project ————————————————————————————————————


async def test_404_serves_the_fallbacks_and_keeps_checking(env: Env) -> None:
    env.seed_support_agent()
    env.mock.agent_config_enabled = False
    config = env.create()

    await config.ready()
    assert config.status == "disabled"
    assert config.prompts.get("support-agent", fallback="Local.").source == "fallback"

    env.mock.agent_config_enabled = True
    await env.clock.advance(FIVE_MINUTES)
    assert config.status == "ok"
    assert config.prompts.get("support-agent").source == "platform"


async def test_404_drops_the_copy_it_held(env: Env) -> None:
    config = await _loaded(env)

    env.mock.agent_config_enabled = False
    assert await config.refresh() is True

    assert config.status == "disabled"
    assert config.config_version is None
    assert config.prompts.list() == []
    assert config.prompts.get("support-agent", fallback="Local.").source == "fallback"
    assert env.gets[-1] is not None

    env.mock.agent_config_enabled = True
    await config.refresh()
    assert env.gets[-1] is None  # no copy, so no conditional GET


# — refresh() ——————————————————————————————————————————————————————————————————


async def test_refresh_answers_true_on_a_change_and_false_on_304(env: Env) -> None:
    config = await _loaded(env)

    assert await config.refresh() is False
    env.mock.seed_model(
        {"name": "support-agent", "provider": "openai", "model": "gpt-5", "version": 3}
    )
    assert await config.refresh() is True
    assert config.models.get("support-agent").model == "gpt-5"


async def test_refresh_shares_one_request_between_calls_that_overlap(env: Env) -> None:
    import asyncio

    config = env.create()
    await config.ready()
    await asyncio.gather(config.refresh(), config.refresh(), config.refresh())
    assert len(env.gets) == 2


async def test_refresh_restarts_the_timer(env: Env) -> None:
    config = env.create()
    await config.ready()

    await env.clock.advance(FIVE_MINUTES - 1)
    await config.refresh()
    await env.clock.advance(1)
    assert len(env.gets) == 2
    assert env.clock.pending == [pytest.approx(FIVE_MINUTES - 1)]
