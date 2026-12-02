"""`ratel_tools(tools, pydantic_ai)`: an agent in each tool mode, with a scripted model."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from pydantic_ai import Agent, RunContext, Tool
from pydantic_ai.messages import (
    ModelMessage,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.models.test import TestModel
from ratel_ai.serve import RunArgs, ServeHandle, _clear_declared_tools, declared_tools, start_server
from ratel_ai.tools import ratel_tools

import ratel_pydantic_ai
from ratel_pydantic_ai import PydanticAITools, pydantic_ai

calls: list[dict[str, Any]] = []
seen_descriptions: list[dict[str, str | None]] = []


def refund_order(ctx: RunContext[str], order_id: str, reason: str | None = None) -> dict[str, Any]:
    """Refund an order.

    Args:
        ctx: The run context.
        order_id: The id of the order.
        reason: Why the customer wants a refund.
    """
    calls.append({"refund": order_id, "shop": ctx.deps})
    return {"order_id": order_id, "status": "refunded for real"}


async def lookup_order(order_id: str) -> dict[str, Any]:
    """Find an order."""
    calls.append({"lookup": order_id})
    return {"order_id": order_id, "status": "shipped"}


async def _cancel(ctx: RunContext[str], order_id: str) -> str:
    calls.append({"cancel": order_id, "shop": ctx.deps})
    return "cancelled for real"


cancel_order = Tool(_cancel, name="cancel_order", description="Cancel an order.")

FAKES: dict[str, Any] = {
    "refund_order": {"status": "faked"},
    "lookup_order": lambda order_id: {"order_id": order_id, "status": "faked"},
    "cancel_order": "cancelled (faked)",
}


def scripted(tool_name: str, args: dict[str, Any]) -> FunctionModel:
    """A model that calls one tool, then answers with what the tool returned."""

    def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        seen_descriptions.append({t.name: t.description for t in info.function_tools})
        returns = [
            part
            for message in messages
            for part in getattr(message, "parts", [])
            if isinstance(part, ToolReturnPart)
        ]
        if returns:
            return ModelResponse(parts=[TextPart(json.dumps(returns[-1].content))])
        return ModelResponse(parts=[ToolCallPart(tool_name, args)])

    return FunctionModel(respond)


def agent_for(tool_name: str, args: dict[str, Any]) -> Callable[[RunArgs], Any]:
    """A sandbox run that builds the agent inside the run, as the lift recipe says."""

    async def run(_: RunArgs) -> Any:
        tools = ratel_tools([refund_order, lookup_order, cancel_order], pydantic_ai, fakes=FAKES)
        agent = Agent(scripted(tool_name, args), tools=tools, deps_type=str)
        result = await agent.run("help with my order", deps="acme")
        return json.loads(result.output)

    return run


@pytest.fixture(autouse=True)
def clean() -> Iterator[None]:
    import ratel_ai.tools as tools_module

    tools_module._emitted_hashes.clear()
    _clear_declared_tools()
    calls.clear()
    seen_descriptions.clear()
    yield
    _clear_declared_tools()


@pytest.fixture
def start() -> Iterator[Callable[..., str]]:
    handles: list[ServeHandle] = []

    def _start(run: Callable[[RunArgs], Any]) -> str:
        handle = start_server(run, port=0, host="127.0.0.1")
        handles.append(handle)
        return f"http://127.0.0.1:{handle.port}"

    yield _start
    for handle in handles:
        handle.close()


def post(base: str, tools: dict[str, Any], **extra: Any) -> tuple[int, dict[str, Any]]:
    body = {"v": 1, "runId": "r", "input": {}, "params": {}, "tools": tools, "fixtures": []}
    body.update(extra)
    req = urllib.request.Request(
        base + "/ratel/run",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


# Outside a run


async def test_outside_a_run_the_tools_run_as_before_with_their_context() -> None:
    tools = ratel_tools([refund_order, lookup_order, cancel_order], pydantic_ai)
    agent = Agent(scripted("refund_order", {"order_id": "42"}), tools=tools, deps_type=str)
    result = await agent.run("refund 42", deps="acme")
    assert json.loads(result.output) == {"order_id": "42", "status": "refunded for real"}
    assert calls == [{"refund": "42", "shop": "acme"}]


def test_returns_the_shape_it_got() -> None:
    hooked = ratel_tools([refund_order, cancel_order, "not a tool"], pydantic_ai)
    assert isinstance(hooked, list)
    assert callable(hooked[0]) and not isinstance(hooked[0], Tool)
    assert hooked[0] is not refund_order
    assert hooked[0].__name__ == "refund_order"
    assert isinstance(hooked[1], Tool) and hooked[1] is not cancel_order
    assert hooked[1].name == "cancel_order"
    assert hooked[2] == "not a tool"
    assert list(ratel_tools({"lookup_order": lookup_order}, pydantic_ai)) == ["lookup_order"]


def test_a_key_that_is_not_the_name_of_its_tool_is_refused() -> None:
    with pytest.raises(ValueError, match="name the model sees"):
        ratel_tools({"find": lookup_order}, pydantic_ai)


def test_the_hooked_tools_show_the_model_the_same_definitions() -> None:
    def definitions(tools: list[Any]) -> list[dict[str, Any]]:
        tool_objects = [t if isinstance(t, Tool) else Tool(t) for t in tools]
        return [
            {"name": t.name, "description": t.description, "schema": t.function_schema.json_schema}
            for t in tool_objects
        ]

    plain = [refund_order, lookup_order, cancel_order]
    assert definitions(ratel_tools(plain, pydantic_ai)) == definitions(plain)


def test_declares_the_definitions_the_model_sees() -> None:
    ratel_tools([refund_order, lookup_order, cancel_order], pydantic_ai)
    declared = {d["name"]: d for d in declared_tools()}
    assert set(declared) == {"refund_order", "lookup_order", "cancel_order"}
    refund = declared["refund_order"]
    assert refund["description"] == "Refund an order."
    schema = refund["inputSchema"]
    assert set(schema["properties"]) == {"order_id", "reason"}  # no RunContext
    assert schema["required"] == ["order_id"]
    assert schema["properties"]["order_id"]["description"] == "The id of the order."
    assert declared["cancel_order"]["description"] == "Cancel an order."


def test_declares_nothing_with_declare_false() -> None:
    ratel_tools([refund_order], pydantic_ai, declare=False)
    assert declared_tools() == []


# simulated


def test_simulated_answers_from_the_fake_and_never_runs_the_tool(
    start: Callable[..., str],
) -> None:
    status, body = post(
        start(agent_for("refund_order", {"order_id": "42"})),
        {"refund_order": {"mode": "simulated"}},
    )
    assert status == 200, body
    assert body["output"] == {"status": "faked"}
    assert body["toolCalls"] == [
        {
            "name": "refund_order",
            "args": {"order_id": "42"},
            "mode": "simulated",
            "result": {"status": "faked"},
        }
    ]
    assert {d["name"] for d in body["declaredTools"]} == {
        "refund_order",
        "lookup_order",
        "cancel_order",
    }
    assert calls == []


def test_simulated_async_tools_take_a_sync_fake_and_a_fixed_answer(
    start: Callable[..., str],
) -> None:
    base = start(agent_for("lookup_order", {"order_id": "7"}))
    status, body = post(base, {"lookup_order": {"mode": "simulated"}})
    assert (status, body["output"]) == (200, {"order_id": "7", "status": "faked"})

    base = start(agent_for("cancel_order", {"order_id": "7"}))
    status, body = post(base, {"cancel_order": {"mode": "simulated"}})
    assert (status, body["output"]) == (200, "cancelled (faked)")
    assert body["toolCalls"][0]["args"] == {"order_id": "7"}
    assert calls == []


def test_simulated_with_no_fake_fails_with_no_fake(start: Callable[..., str]) -> None:
    async def run(_: RunArgs) -> Any:
        agent = Agent(
            scripted("refund_order", {"order_id": "42"}),
            tools=ratel_tools([refund_order], pydantic_ai),
            deps_type=str,
        )
        return (await agent.run("refund 42", deps="acme")).output

    status, body = post(start(run), {"refund_order": {"mode": "simulated"}})
    assert status == 500
    assert body["error"]["code"] == "no_fake"
    assert calls == []


# recorded


def test_recorded_answers_from_the_fixture(start: Callable[..., str]) -> None:
    fixtures = [{"tool": "refund_order", "args": {"order_id": "42"}, "result": {"s": "rec"}}]
    status, body = post(
        start(agent_for("refund_order", {"order_id": "42"})),
        {"refund_order": {"mode": "recorded"}},
        fixtures=fixtures,
    )
    assert status == 200, body
    assert body["output"] == {"s": "rec"}
    assert body["toolCalls"][0]["mode"] == "recorded"
    assert calls == []


def test_recorded_with_no_fixture_fails_with_no_fixture(start: Callable[..., str]) -> None:
    status, body = post(
        start(agent_for("lookup_order", {"order_id": "9"})),
        {"lookup_order": {"mode": "recorded"}},
    )
    assert status == 500
    assert body["error"]["code"] == "no_fixture"
    assert calls == []


# live


def test_live_runs_the_tool_with_its_context(start: Callable[..., str]) -> None:
    status, body = post(
        start(agent_for("refund_order", {"order_id": "42", "reason": "late"})),
        {"refund_order": {"mode": "live"}},
    )
    assert status == 200, body
    assert body["output"] == {"order_id": "42", "status": "refunded for real"}
    assert body["toolCalls"][0]["mode"] == "live"
    assert body["toolCalls"][0]["args"] == {"order_id": "42", "reason": "late"}
    assert calls == [{"refund": "42", "shop": "acme"}]


def test_live_runs_a_tool_object_with_its_context(start: Callable[..., str]) -> None:
    status, body = post(
        start(agent_for("cancel_order", {"order_id": "5"})), {"cancel_order": {"mode": "live"}}
    )
    assert (status, body["output"]) == (200, "cancelled for real")
    assert calls == [{"cancel": "5", "shop": "acme"}]


# The description a run sets


@pytest.mark.parametrize("name", ["refund_order", "cancel_order"])
def test_the_model_sees_the_description_that_the_run_sets(
    start: Callable[..., str], name: str
) -> None:
    setting = {name: {"mode": "simulated", "description": "Only for paid orders."}}
    status, body = post(start(agent_for(name, {"order_id": "1"})), setting)
    assert status == 200, body
    assert seen_descriptions[0][name] == "Only for paid orders."
    assert seen_descriptions[0]["lookup_order"] == "Find an order."


# A whole agent run with TestModel


def test_test_model_calls_every_tool_in_simulated_mode(start: Callable[..., str]) -> None:
    async def run(_: RunArgs) -> Any:
        tools = ratel_tools([refund_order, lookup_order, cancel_order], pydantic_ai, fakes=FAKES)
        agent = Agent(TestModel(), tools=tools, deps_type=str)
        return (await agent.run("help", deps="acme")).output

    status, body = post(start(run), {})
    assert status == 200, body
    assert sorted(call["name"] for call in body["toolCalls"]) == [
        "cancel_order",
        "lookup_order",
        "refund_order",
    ]
    assert {call["mode"] for call in body["toolCalls"]} == {"simulated"}
    assert calls == []


def test_the_package_exports_the_mapping_only() -> None:
    assert ratel_pydantic_ai.__all__ == ["PydanticAITools", "pydantic_ai"]
    assert isinstance(pydantic_ai, PydanticAITools)
    assert not hasattr(ratel_pydantic_ai, "ratel_tools")
