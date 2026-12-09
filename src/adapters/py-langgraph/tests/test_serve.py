"""`serve(graph)`, `with_ratel(tools)` and `fake`: a graph in each mode, with a scripted model.

The graph is `create_react_agent` with one tool of each kind: a sync `@tool` with an injected
state, an async `@tool` that reads the `RunnableConfig`, and an MCP server's tool from
`langchain-mcp-adapters`.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Annotated, Any

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import BaseTool, tool
from langchain_mcp_adapters.client import MultiServerMCPClient
from langgraph.prebuilt import InjectedState, ToolNode, create_react_agent
from pydantic import BaseModel
from ratel_ai import telemetry

import ratel_ai_langgraph
from ratel_ai_langgraph import fake, with_ratel
from ratel_ai_langgraph import run_function as run_function_of
from tests.helpers import ScriptedModel, post, scripted, seen_descriptions, seen_messages

MCP_SERVER = Path(__file__).parent / "mcp_server.py"


@tool
def lookup_order(order_id: str, state: Annotated[dict[str, Any], InjectedState]) -> dict[str, Any]:
    """Find an order by its id."""
    return {
        "order_id": order_id,
        "status": "shipped",
        "source": "real",
        "messages": len(state["messages"]),
    }


@tool
async def refund_order(
    order_id: str, config: RunnableConfig, reason: str | None = None
) -> dict[str, str]:
    """Refund an order."""
    return {"status": "refunded", "by": config["configurable"]["shop"], "source": "real"}


def _mcp_tools() -> list[BaseTool]:
    client = MultiServerMCPClient(
        {
            "issues": {
                "command": sys.executable,
                "args": [str(MCP_SERVER)],
                "transport": "stdio",
            }
        }
    )
    tools: list[BaseTool] = asyncio.run(client.get_tools())
    return tools


MCP_TOOLS = _mcp_tools()

FAKES = [
    fake(lookup_order, lambda order_id: {"order_id": order_id, "source": "fake"}),
    fake(refund_order, {"status": "refunded", "source": "fake"}),
    fake("create_issue", {"id": 99, "source": "fake"}),
]

# The kind of tool, the call the scripted model makes, and what each mode answers.
KINDS = {
    "@tool sync, injected state": (
        "lookup_order",
        {"order_id": "A1"},
        {"order_id": "A1", "source": "fake"},
        {"order_id": "A1", "status": "shipped", "source": "real", "messages": 2},
    ),
    "@tool async, RunnableConfig": (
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
KIND_IDS = list(KINDS)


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
    monkeypatch.setattr(ratel_ai_langgraph, "_catalogs", {})
    monkeypatch.delenv("RATEL_BASE_URL", raising=False)
    seen_descriptions.clear()
    seen_messages.clear()
    yield logger


def make_graph(model: ScriptedModel, *, agent: str = "support", **node: Any) -> Any:
    tools = with_ratel([lookup_order, refund_order, *MCP_TOOLS], agent=agent)
    if node:
        return create_react_agent(model, ToolNode(tools, **node))
    return create_react_agent(model, tools)


def served(
    start: Callable[..., str], tool: str | None, args: dict[str, Any] | None = None, **options: Any
) -> str:
    options.setdefault("fakes", FAKES)
    graph = options.pop("graph", None) or make_graph(scripted(tool, args))
    return start(run_function_of(graph, **options))


def output(body: dict[str, Any]) -> Any:
    return json.loads(body["output"])


PARAMS = {"shop": "acme"}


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


def test_no_fake_fails_the_run_when_the_tool_node_handles_errors(
    start: Callable[..., str],
) -> None:
    graph = make_graph(scripted("lookup_order", {"order_id": "A1"}), handle_tool_errors=True)
    base = served(start, None, fakes=[], graph=graph)
    status, body = post(base, {"lookup_order": {"mode": "simulated"}}, input="Help")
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


class Order(BaseModel):
    id: str
    placed: datetime.date


@tool
def refund(order: Order) -> str:
    """Refund an order."""
    return "refunded for real"


def test_recorded_matches_a_tool_with_structured_arguments(start: Callable[..., str]) -> None:
    args = {"order": {"id": "A1", "placed": "2024-01-02"}}
    graph = create_react_agent(scripted("refund", args), with_ratel([refund], agent="support"))
    fixtures = [{"tool": "refund", "args": args, "result": {"recorded": True}}]
    base = served(start, None, graph=graph)
    status, body = post(base, {"refund": {"mode": "recorded"}}, input="Help", fixtures=fixtures)
    assert status == 200, body
    assert output(body) == {"recorded": True}
    assert body["toolCalls"][0]["args"] == args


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
    base = served(start, tool, args)
    status, body = post(base, {tool: {"mode": "live"}}, input="Help", params=PARAMS)
    assert status == 200, body
    assert output(body) == real
    assert body["toolCalls"][0]["mode"] == "live"
    assert body["toolCalls"][0]["args"] == args


def test_the_run_lists_every_tool_of_the_agent(start: Callable[..., str]) -> None:
    status, body = post(served(start, None), {}, input="Hi")
    assert status == 200, body
    assert body["output"] == "done"
    declared = {tool["name"]: tool for tool in body["declaredTools"]}
    assert set(declared) == {"lookup_order", "refund_order", "create_issue"}
    assert declared["refund_order"]["description"] == "Refund an order."
    assert set(declared["lookup_order"]["inputSchema"]["properties"]) == {"order_id"}
    assert "title" in json.dumps(declared["create_issue"])


def test_a_graph_built_in_the_run_shows_the_description_the_run_sets(
    start: Callable[..., str],
) -> None:
    def build() -> Any:
        return make_graph(scripted(None))

    tools = {
        "lookup_order": {"mode": "live", "description": "Look up one order."},
        "create_issue": {"mode": "live", "description": "File a bug."},
    }
    status, body = post(served(start, None, graph=build), tools, input="Hi")
    assert status == 200, body
    assert seen_descriptions[0]["lookup_order"] == "Look up one order."
    assert seen_descriptions[0]["create_issue"] == "File a bug."
    assert seen_descriptions[0]["refund_order"] == "Refund an order."


def test_an_async_graph_function_is_awaited(start: Callable[..., str]) -> None:
    async def build() -> Any:
        return make_graph(scripted("lookup_order", {"order_id": "A1"}))

    base = served(start, None, graph=build)
    status, body = post(base, {"lookup_order": {"mode": "simulated"}}, input="Hi")
    assert status == 200, body
    assert output(body) == {"order_id": "A1", "source": "fake"}


def test_a_graph_built_before_the_run_refuses_a_description(start: Callable[..., str]) -> None:
    tools = {"lookup_order": {"mode": "live", "description": "Look up one order."}}
    status, body = post(served(start, None), tools, input="Hi")
    assert status == 500
    assert body["error"]["code"] == "override_unsupported"


def test_the_messages_go_in_the_graph_state(start: Callable[..., str]) -> None:
    messages = [
        {"role": "system", "content": "Be brief."},
        {"role": "user", "content": "My order is late."},
        {"role": "assistant", "content": "Which order?"},
        {"role": "user", "content": [{"type": "text", "text": "A1"}]},
    ]
    status, body = post(served(start, None), {}, input={"messages": messages})
    assert status == 200, body
    sent = seen_messages[0]
    assert isinstance(sent[0], SystemMessage) and sent[0].content == "Be brief."
    assert isinstance(sent[1], HumanMessage) and sent[1].content == "My order is late."
    assert isinstance(sent[2], AIMessage) and sent[2].content == "Which order?"
    assert isinstance(sent[3], HumanMessage) and sent[3].text == "A1"


def test_a_tool_message_fails_with_invalid_input(start: Callable[..., str]) -> None:
    messages = [{"role": "tool", "content": "{}"}, {"role": "user", "content": "Hi"}]
    status, body = post(served(start, None), {}, input={"messages": messages})
    assert status == 500
    assert body["error"]["code"] == "invalid_input"


def test_the_run_response_has_the_usage(start: Callable[..., str]) -> None:
    base = served(start, "lookup_order", {"order_id": "A1"})
    status, body = post(base, {}, input="Hi")
    assert status == 200, body
    # Two model calls: the tool call, then the answer.
    assert body["usage"]["inputTokens"] == 20
    assert body["usage"]["outputTokens"] == 10


def test_the_params_reach_the_config(start: Callable[..., str]) -> None:
    base = served(start, "refund_order", {"order_id": "A1"})
    status, body = post(base, {"refund_order": {"mode": "live"}}, input="Hi", params={"shop": "x"})
    assert status == 200, body
    assert output(body)["by"] == "x"


def test_the_catalog_names_the_agent(start: Callable[..., str], logger: _Logger) -> None:
    base = served(start, None, graph=make_graph(scripted(None), agent="billing"))
    post(base, {}, input="Hi")
    agents = {event["attributes"].get("gen_ai.agent.name") for event in logger.events}
    assert agents == {"billing"}


def test_serve_declares_the_catalog_it_names(start: Callable[..., str]) -> None:
    make_graph(scripted(None), agent="other")
    graph = make_graph(scripted(None), agent="support")
    status, body = post(served(start, None, graph=graph, agent="support"), {}, input="Hi")
    assert status == 200, body
    assert len(body["declaredTools"]) == 3


async def test_with_ratel_sends_the_catalog_at_the_first_call(logger: _Logger) -> None:
    graph = make_graph(scripted("lookup_order", {"order_id": "A1"}))
    assert logger.events == []
    result = await graph.ainvoke({"messages": [HumanMessage("Hi")]})
    assert json.loads(result["messages"][-1].text)["source"] == "real"
    sent = len(logger.events)
    assert sent > 0
    assert {event["attributes"]["gen_ai.agent.name"] for event in logger.events} == {"support"}
    await graph.ainvoke({"messages": [HumanMessage("Again")]})
    assert len(logger.events) == sent


async def test_with_ratel_outside_a_run_runs_the_real_tools() -> None:
    graph = make_graph(scripted("create_issue", {"title": "Broken"}))
    result = await graph.ainvoke({"messages": [HumanMessage("Hi")]})
    assert json.loads(result["messages"][-1].text) == {"id": 1, "title": "Broken", "source": "real"}


def test_with_ratel_outside_a_run_runs_a_sync_graph() -> None:
    graph = make_graph(scripted("lookup_order", {"order_id": "A1"}))
    result = graph.invoke({"messages": [HumanMessage("Hi")]})
    assert json.loads(result["messages"][-1].text)["source"] == "real"


def test_with_ratel_keeps_the_tools_for_bind_tools_and_tool_node() -> None:
    tools = with_ratel([lookup_order, refund_order, *MCP_TOOLS], agent="support")
    assert [t.name for t in tools] == ["lookup_order", "refund_order", "create_issue"]
    assert all(isinstance(t, BaseTool) for t in tools)
    assert tools[0].tool_call_schema.model_json_schema() == (  # type: ignore[union-attr]
        lookup_order.tool_call_schema.model_json_schema()  # type: ignore[union-attr]
    )
    assert tools[2].response_format == "content_and_artifact"
    assert with_ratel(tools, agent="support")[0].name == "lookup_order"


def test_with_ratel_takes_a_function() -> None:
    def cancel_order(order_id: str) -> str:
        """Cancel an order."""
        return "cancelled"

    (hooked,) = with_ratel([cancel_order], agent="support")
    assert hooked.name == "cancel_order"
    assert hooked.description == "Cancel an order."
    assert hooked.invoke({"order_id": "A1"}) == "cancelled"
    assert fake(cancel_order, "x").tool == "cancel_order"


def test_with_ratel_needs_an_agent() -> None:
    with pytest.raises(TypeError, match="agent"):
        with_ratel([lookup_order], agent="")
    with pytest.raises(TypeError):
        with_ratel([42], agent="support")  # type: ignore[list-item]


def test_fake_takes_a_tool_or_a_name() -> None:
    assert fake(lookup_order, {}).tool == "lookup_order"
    assert fake(MCP_TOOLS[0], {}).tool == "create_issue"
    assert fake("create_issue", {}).tool == "create_issue"
    with pytest.raises(TypeError):
        fake(42, {})  # type: ignore[arg-type]


def test_exports() -> None:
    assert ratel_ai_langgraph.__all__ == ["fake", "serve", "with_ratel"]
