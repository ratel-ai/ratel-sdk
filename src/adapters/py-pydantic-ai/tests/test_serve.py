"""`serve(agent)`, `with_ratel(agent)` and `fake`: an agent in each mode, with a scripted model.

The agent has one tool of each kind: `tools=`, `@agent.tool` and an MCP server's.
"""

from __future__ import annotations

import asyncio
import datetime
import json
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel
from pydantic_ai import Agent, RunContext
from pydantic_ai.mcp import MCPToolset
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    UserPromptPart,
)
from pydantic_ai.models import Model
from pydantic_ai.models.function import AgentInfo, FunctionModel
from ratel_ai import telemetry

import ratel_ai_pydantic_ai
from ratel_ai_pydantic_ai import fake, with_ratel
from ratel_ai_pydantic_ai import run_function as run_function_of
from tests.helpers import post, scripted, seen_descriptions, seen_messages

MCP_SERVER = Path(__file__).parent / "mcp_server.py"


def lookup_order(order_id: str) -> dict[str, str]:
    """Find an order by its id."""
    return {"order_id": order_id, "status": "shipped", "source": "real"}


async def refund_order(
    ctx: RunContext[str], order_id: str, reason: str | None = None
) -> dict[str, str]:
    """Refund an order."""
    return {"status": "refunded", "by": ctx.deps, "source": "real"}


def make_agent(model: Model) -> Agent[str, str]:
    agent = Agent(
        model,
        name="support",
        deps_type=str,
        tools=[lookup_order],
        toolsets=[MCPToolset(MCP_SERVER)],
    )
    agent.tool(refund_order)
    return agent


FAKES = [
    fake(lookup_order, lambda order_id: {"order_id": order_id, "source": "fake"}),
    fake(refund_order, {"status": "refunded", "source": "fake"}),
    fake("create_issue", {"id": 99, "source": "fake"}),
]

# The kind of tool, the call the scripted model makes, and what each mode answers.
KINDS = {
    "tools=": (
        "lookup_order",
        {"order_id": "A1"},
        {"order_id": "A1", "source": "fake"},
        {"order_id": "A1", "status": "shipped", "source": "real"},
    ),
    "@agent.tool": (
        "refund_order",
        {"order_id": "A1"},
        {"status": "refunded", "source": "fake"},
        {"status": "refunded", "by": "acme", "source": "real"},
    ),
    "mcp": (
        "create_issue",
        {"title": "Broken"},
        {"id": 99, "source": "fake"},
        {"id": 1, "title": "Broken", "source": "real"},
    ),
}


class _Logger:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def emit(self, *, event_name: str, attributes: dict[str, Any]) -> None:
        self.events.append({"event_name": event_name, "attributes": attributes})


@pytest.fixture(autouse=True)
def logger(monkeypatch: pytest.MonkeyPatch) -> Iterator[_Logger]:
    logger = _Logger()
    monkeypatch.setattr(telemetry, "_ENABLED", True)
    monkeypatch.setattr(telemetry, "_logger", lambda: logger)
    import ratel_ai.tools as tools_module

    monkeypatch.setattr(tools_module, "_sent_hashes", {})
    monkeypatch.delenv("RATEL_BASE_URL", raising=False)
    seen_descriptions.clear()
    seen_messages.clear()
    yield logger


def served(
    start: Callable[..., str], tool: str | None, args: dict[str, Any] | None = None, **options: Any
) -> str:
    options.setdefault("fakes", FAKES)
    options.setdefault("deps", lambda call: "acme")
    return start(run_function_of(make_agent(scripted(tool, args)), **options))


def output(body: dict[str, Any]) -> Any:
    return json.loads(body["output"])


KIND_IDS = list(KINDS)


@pytest.mark.parametrize("kind", KIND_IDS)
def test_simulated_answers_from_the_fake(start: Callable[..., str], kind: str) -> None:
    tool, args, faked, _ = KINDS[kind]
    status, body = post(served(start, tool, args), {tool: {"mode": "simulated"}}, input="Help")
    assert status == 200, body
    assert output(body) == faked
    assert body["toolCalls"] == [{"name": tool, "args": args, "mode": "simulated", "result": faked}]


@pytest.mark.parametrize("kind", KIND_IDS)
def test_simulated_without_a_fake_fails_with_no_fake(start: Callable[..., str], kind: str) -> None:
    tool, args, _, _ = KINDS[kind]
    base = served(start, tool, args, fakes=[])
    status, body = post(base, {tool: {"mode": "simulated"}}, input="Help")
    assert status == 500
    assert body["error"]["code"] == "no_fake"


@pytest.mark.parametrize("kind", KIND_IDS)
def test_recorded_answers_from_the_fixture(start: Callable[..., str], kind: str) -> None:
    tool, args, _, _ = KINDS[kind]
    fixtures = [{"tool": tool, "args": args, "result": {"recorded": True}}]
    base = served(start, tool, args)
    status, body = post(base, {tool: {"mode": "recorded"}}, input="Help", fixtures=fixtures)
    assert status == 200, body
    assert output(body) == {"recorded": True}
    assert body["toolCalls"][0]["mode"] == "recorded"


@pytest.mark.parametrize("kind", KIND_IDS)
def test_recorded_without_a_fixture_fails_with_no_fixture(
    start: Callable[..., str], kind: str
) -> None:
    tool, args, _, _ = KINDS[kind]
    status, body = post(served(start, tool, args), {tool: {"mode": "recorded"}}, input="Help")
    assert status == 500
    assert body["error"]["code"] == "no_fixture"


@pytest.mark.parametrize("kind", KIND_IDS)
def test_live_runs_the_real_tool(start: Callable[..., str], kind: str) -> None:
    tool, args, _, real = KINDS[kind]
    status, body = post(served(start, tool, args), {tool: {"mode": "live"}}, input="Help")
    assert status == 200, body
    assert output(body) == real
    assert body["toolCalls"][0]["mode"] == "live"


class Order(BaseModel):
    id: str
    placed: datetime.date


def refund(order: Order) -> str:
    """Refund an order."""
    return "refunded for real"


def test_recorded_matches_a_tool_with_structured_arguments(start: Callable[..., str]) -> None:
    args = {"order": {"id": "A1", "placed": "2024-01-02"}}
    agent = Agent(scripted("refund", args), name="support", tools=[refund])
    fixtures = [{"tool": "refund", "args": args, "result": "recorded"}]
    base = start(run_function_of(agent))
    status, body = post(base, {"refund": {"mode": "recorded"}}, input="Help", fixtures=fixtures)
    assert status == 200, body
    assert output(body) == "recorded"
    assert body["toolCalls"][0]["args"] == args


def test_a_model_client_bound_to_its_loop_works_in_every_run(start: Callable[..., str]) -> None:
    # An HTTP client (AsyncOpenAI's) keeps the loop of the first run that used it.
    bound: list[asyncio.AbstractEventLoop] = []

    async def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        loop = asyncio.get_running_loop()
        bound.append(bound[0] if bound else loop)
        if bound[0] is not loop:
            raise RuntimeError("Event loop is closed")
        return ModelResponse(parts=[TextPart("done")])

    base = start(run_function_of(Agent(FunctionModel(respond), name="support")))
    assert [post(base, {}, input="Help")[0] for _ in range(3)] == [200, 200, 200]


def test_the_run_lists_every_tool_of_the_agent(start: Callable[..., str]) -> None:
    status, body = post(served(start, None), {}, input="Hi")
    assert status == 200, body
    assert body["output"] == "done"
    declared = {tool["name"]: tool for tool in body["declaredTools"]}
    assert set(declared) == {"lookup_order", "refund_order", "create_issue"}
    assert declared["refund_order"]["description"] == "Refund an order."
    assert "title" in json.dumps(declared["create_issue"])


def test_the_model_sees_the_description_the_run_sets(start: Callable[..., str]) -> None:
    tools = {
        "lookup_order": {"mode": "live", "description": "Look up one order."},
        "create_issue": {"mode": "live", "description": "File a bug."},
    }
    status, body = post(served(start, None), tools, input="Hi")
    assert status == 200, body
    assert seen_descriptions[0]["lookup_order"] == "Look up one order."
    assert seen_descriptions[0]["create_issue"] == "File a bug."
    assert seen_descriptions[0]["refund_order"] == "Refund an order."


def test_the_messages_before_the_last_go_in_the_history(start: Callable[..., str]) -> None:
    messages = [
        {"role": "user", "content": "My order is late."},
        {"role": "assistant", "content": "Which order?"},
        {"role": "user", "content": [{"type": "text", "text": "A1"}]},
    ]
    status, body = post(served(start, None), {}, input={"messages": messages})
    assert status == 200, body
    sent = seen_messages[0]
    assert isinstance(sent[0], ModelRequest)
    first = sent[0].parts[0]
    assert isinstance(first, UserPromptPart) and first.content == "My order is late."
    assert isinstance(sent[1], ModelResponse)
    assert sent[1].parts == [TextPart("Which order?")]
    last = sent[-1]
    assert isinstance(last, ModelRequest)
    assert any(isinstance(p, UserPromptPart) and p.content == "A1" for p in last.parts)


def test_a_tool_message_fails_with_invalid_input(start: Callable[..., str]) -> None:
    messages = [{"role": "tool", "content": "{}"}, {"role": "user", "content": "Hi"}]
    status, body = post(served(start, None), {}, input={"messages": messages})
    assert status == 500
    assert body["error"]["code"] == "invalid_input"


def test_the_run_response_has_the_usage(start: Callable[..., str]) -> None:
    status, body = post(served(start, "lookup_order", {"order_id": "A1"}), {}, input="Hi")
    assert status == 200, body
    assert body["usage"]["inputTokens"] > 0
    assert body["usage"]["outputTokens"] > 0


def test_the_catalog_names_the_agent(start: Callable[..., str], logger: _Logger) -> None:
    post(served(start, None, name="billing"), {}, input="Hi")
    agents = {event["attributes"].get("gen_ai.agent.name") for event in logger.events}
    assert agents == {"billing"}


async def test_with_ratel_sends_the_catalog_at_the_first_run(logger: _Logger) -> None:
    agent = with_ratel(make_agent(scripted("lookup_order", {"order_id": "A1"})))
    assert logger.events == []
    result = await agent.run("Hi", deps="acme")
    assert json.loads(result.output) == {"order_id": "A1", "status": "shipped", "source": "real"}
    sent = len(logger.events)
    assert sent > 0
    assert {event["attributes"]["gen_ai.agent.name"] for event in logger.events} == {"support"}
    await agent.run("Again", deps="acme")
    assert len(logger.events) == sent


async def test_with_ratel_sends_the_catalog_when_the_model_calls_no_tool(logger: _Logger) -> None:
    agent = with_ratel(make_agent(scripted(None)))
    await agent.run("Hi", deps="acme")
    sent = {event["attributes"]["ratel.catalog.id"] for event in logger.events}
    assert sent == {"lookup_order", "refund_order", "create_issue"}
    assert {event["attributes"]["gen_ai.agent.name"] for event in logger.events} == {"support"}


async def test_with_ratel_outside_a_run_runs_the_real_tools() -> None:
    agent = with_ratel(make_agent(scripted("create_issue", {"title": "Broken"})))
    result = await agent.run("Hi", deps="acme")
    assert json.loads(result.output) == {"id": 1, "title": "Broken", "source": "real"}


def test_with_ratel_needs_a_name() -> None:
    agent = Agent(scripted(None))
    with pytest.raises(TypeError, match="name"):
        with_ratel(agent)
    assert with_ratel(agent, name="x").catalog_name == "x"


def test_with_ratel_twice_is_the_same_agent() -> None:
    agent = with_ratel(make_agent(scripted(None)))
    assert with_ratel(agent) is agent


def test_fake_takes_a_tool_or_a_name() -> None:
    assert fake(lookup_order, {}).tool == "lookup_order"
    assert fake("create_issue", {}).tool == "create_issue"
    with pytest.raises(TypeError):
        fake(42, {})  # type: ignore[call-overload]


def test_exports() -> None:
    assert ratel_ai_pydantic_ai.__all__ == ["fake", "serve", "with_ratel"]
    assert not hasattr(ratel_ai_pydantic_ai, "Tool")
    assert not hasattr(ratel_ai_pydantic_ai, "tool")
