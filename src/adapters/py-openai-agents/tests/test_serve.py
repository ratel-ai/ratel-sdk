"""`serve(agent)`, `with_ratel(agent)` and `fake`: an agent in each mode, with a scripted model.

The agent has one tool of each kind: a sync `@function_tool`, an async one that reads the run's
context, and an MCP server's.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from agents import Agent, Handoff, RunContextWrapper, Runner, WebSearchTool, function_tool, handoff
from agents.mcp import MCPServerStdio
from agents.models.interface import Model
from agents.testing import ModelCall, ModelStep, ScriptedModel, assistant_message, function_call
from ratel_ai import telemetry

import ratel_ai_openai_agents
from ratel_ai_openai_agents import fake, with_ratel
from ratel_ai_openai_agents import run_function as run_function_of
from tests.helpers import as_json, post, scripted, seen_descriptions, seen_inputs, seen_tools

MCP_SERVER = Path(__file__).parent / "mcp_server.py"


@function_tool
def lookup_order(order_id: str) -> dict[str, str]:
    """Find an order by its id."""
    return {"order_id": order_id, "status": "shipped", "source": "real"}


@function_tool
async def refund_order(
    ctx: RunContextWrapper[str], order_id: str, reason: str | None = None
) -> dict[str, str]:
    """Refund an order."""
    return {"status": "refunded", "by": ctx.context, "source": "real"}


def issues_server() -> MCPServerStdio:
    return MCPServerStdio(
        params={"command": sys.executable, "args": [str(MCP_SERVER)]}, name="issues"
    )


def make_agent(model: Model, server: MCPServerStdio | None = None) -> Agent[str]:
    return Agent(
        name="support",
        model=model,
        tools=[lookup_order, refund_order, WebSearchTool()],
        mcp_servers=[server or issues_server()],
    )


FAKES = [
    fake(lookup_order, lambda order_id: {"order_id": order_id, "source": "fake"}),
    fake(refund_order, {"status": "refunded", "source": "fake"}),
    fake("create_issue", {"id": 99, "source": "fake"}),
]

# The kind of tool, the call the scripted model makes, and what each mode answers.
KINDS = {
    "function_tool": (
        "lookup_order",
        {"order_id": "A1"},
        {"order_id": "A1", "source": "fake"},
        {"order_id": "A1", "status": "shipped", "source": "real"},
    ),
    "function_tool with context": (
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
    monkeypatch.delenv("RATEL_BASE_URL", raising=False)
    seen_descriptions.clear()
    seen_inputs.clear()
    seen_tools.clear()
    yield logger


def served(
    start: Callable[..., str], tool: str | None, args: dict[str, Any] | None = None, **options: Any
) -> str:
    options.setdefault("fakes", FAKES)
    options.setdefault("context", lambda call: "acme")
    return start(run_function_of(make_agent(scripted(tool, args)), **options))


def output(body: dict[str, Any]) -> Any:
    return json.loads(body["output"])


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
    assert status == 500, body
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
    assert status == 500, body
    assert body["error"]["code"] == "no_fixture"


@pytest.mark.parametrize("kind", KIND_IDS)
def test_live_runs_the_real_tool(start: Callable[..., str], kind: str) -> None:
    tool, args, _, real = KINDS[kind]
    status, body = post(served(start, tool, args), {tool: {"mode": "live"}}, input="Help")
    assert status == 200, body
    assert output(body) == real
    assert body["toolCalls"] == [{"name": tool, "args": args, "mode": "live", "result": real}]


def test_the_run_lists_every_function_and_mcp_tool(start: Callable[..., str]) -> None:
    status, body = post(served(start, None), {}, input="Hi")
    assert status == 200, body
    assert body["output"] == "done"
    declared = {tool["name"]: tool for tool in body["declaredTools"]}
    # The hosted web search is not in the catalog: OpenAI runs it.
    assert set(declared) == {"lookup_order", "refund_order", "create_issue"}
    assert declared["refund_order"]["description"] == "Refund an order."
    assert "title" in json.dumps(declared["create_issue"])
    # The model still gets it, as it was.
    assert any(isinstance(tool, WebSearchTool) for tool in seen_tools[0])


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


def test_the_run_messages_go_to_the_runner(start: Callable[..., str]) -> None:
    messages = [
        {"role": "system", "content": "Be brief."},
        {"role": "user", "content": "My order is late."},
        {"role": "assistant", "content": "Which order?"},
        {"role": "user", "content": [{"type": "text", "text": "A1"}]},
    ]
    status, body = post(served(start, None), {}, input={"messages": messages})
    assert status == 200, body
    sent = [
        (item["role"], item["content"])
        for item in seen_inputs[0]
        if isinstance(item, dict) and "role" in item
    ]
    assert sent == [
        ("system", "Be brief."),
        ("user", "My order is late."),
        ("assistant", "Which order?"),
        ("user", "A1"),
    ]


def test_a_tool_message_fails_with_invalid_input(start: Callable[..., str]) -> None:
    messages = [{"role": "tool", "content": "{}"}, {"role": "user", "content": "Hi"}]
    status, body = post(served(start, None), {}, input={"messages": messages})
    assert status == 500
    assert body["error"]["code"] == "invalid_input"


def test_the_run_response_has_the_usage(start: Callable[..., str]) -> None:
    status, body = post(served(start, "lookup_order", {"order_id": "A1"}), {}, input="Hi")
    assert status == 200, body
    assert body["usage"]["inputTokens"] == 20
    assert body["usage"]["outputTokens"] == 10


def test_the_catalog_names_the_agent(start: Callable[..., str], logger: _Logger) -> None:
    post(served(start, None, name="billing"), {}, input="Hi")
    agents = {event["attributes"].get("gen_ai.agent.name") for event in logger.events}
    assert agents == {"billing"}


def test_two_runs_in_a_row_connect_the_mcp_server_each_time(start: Callable[..., str]) -> None:
    agent = make_agent(scripted("create_issue", {"title": "Broken"}))
    base = start(run_function_of(agent, fakes=FAKES))
    for _ in range(2):
        status, body = post(base, {"create_issue": {"mode": "live"}}, input="Help")
        assert status == 200, body
        assert output(body)["source"] == "real"


async def test_with_ratel_sends_the_catalog_when_the_model_calls_no_tool(logger: _Logger) -> None:
    server = issues_server()
    agent = with_ratel(make_agent(scripted(None), server=server))
    async with server:
        await Runner.run(agent, "Hi", context="acme")
    assert logger.events != []
    assert {event["attributes"]["gen_ai.agent.name"] for event in logger.events} == {"support"}


async def test_with_ratel_sends_the_catalog_at_the_first_run(logger: _Logger) -> None:
    server = issues_server()
    agent = with_ratel(make_agent(scripted("lookup_order", {"order_id": "A1"}), server=server))
    assert logger.events == []
    async with server:
        result = await Runner.run(agent, "Hi", context="acme")
        assert as_json(result.final_output) == {
            "order_id": "A1",
            "status": "shipped",
            "source": "real",
        }
        sent = len(logger.events)
        assert sent > 0
        names = {event["attributes"]["gen_ai.agent.name"] for event in logger.events}
        assert names == {"support"}
        await Runner.run(agent, "Again", context="acme")
    assert len(logger.events) == sent


async def test_with_ratel_outside_a_run_runs_the_real_tools() -> None:
    server = issues_server()
    agent = with_ratel(make_agent(scripted("create_issue", {"title": "Broken"}), server=server))
    async with server:
        result = await Runner.run(agent, "Hi", context="acme")
    assert as_json(result.final_output) == {"id": 1, "title": "Broken", "source": "real"}


def test_with_ratel_returns_a_clone() -> None:
    original = make_agent(scripted(None))
    agent = with_ratel(original)
    assert agent is not original
    assert isinstance(agent, Agent)
    assert type(original) is Agent
    assert original.mcp_servers[0] is not agent.mcp_servers[0]
    assert agent.tools == original.tools
    assert with_ratel(agent) is agent
    assert type(agent.clone(instructions="Be brief.")) is type(agent)


def test_with_ratel_names_the_catalog() -> None:
    agent = with_ratel(make_agent(scripted(None)), name="billing")
    assert getattr(agent, "ratel_catalog", None) == "billing"
    assert getattr(with_ratel(make_agent(scripted(None))), "ratel_catalog", None) == "support"


async def test_with_ratel_wraps_the_agents_it_hands_off_to(logger: _Logger) -> None:
    billing = Agent[str](name="billing", tools=[lookup_order])
    agent = with_ratel(Agent[str](name="triage", handoffs=[billing], tools=[refund_order]))
    handed = agent.handoffs[0]
    assert isinstance(handed, Agent) and handed is not billing
    assert getattr(handed, "ratel_catalog", None) == "billing"


def _handoff_model(target: str, tool: str, args: dict[str, Any]) -> Model:
    """Triage hands off to `target`; the agent there calls `tool`, then answers with its output."""

    def respond(call: ModelCall) -> Any:
        items = call.input if isinstance(call.input, list) else []
        outputs = {
            item["call_id"]: item["output"]
            for item in items
            if isinstance(item, dict) and item.get("type") == "function_call_output"
        }
        if "c2" in outputs:
            text = outputs["c2"]
            if not isinstance(text, str):
                text = "".join(part.get("text", "") for part in text)
            return ModelStep(output=[assistant_message(json.dumps(as_json(text)))])
        if "c1" in outputs:
            return ModelStep(output=[function_call(tool, args, call_id="c2")])
        return ModelStep(output=[function_call(target, {}, call_id="c1")])

    return ScriptedModel([ModelStep.respond(respond) for _ in range(10)])


@pytest.mark.parametrize("form", ["Agent", "handoff(Agent)"])
@pytest.mark.parametrize("kind", ["function_tool", "mcp"])
def test_a_handoff_targets_tools_answer_in_the_runs_mode(
    start: Callable[..., str], form: str, kind: str
) -> None:
    tool, args, faked, _ = KINDS[kind]
    model = _handoff_model("transfer_to_billing", tool, args)
    billing = Agent[str](
        name="billing", model=model, tools=[lookup_order], mcp_servers=[issues_server()]
    )
    target: Any = billing if form == "Agent" else handoff(billing)
    triage = Agent[str](name="triage", model=model, handoffs=[target])
    base = start(run_function_of(triage, fakes=FAKES))
    status, body = post(base, {tool: {"mode": "simulated"}}, input="Help")
    assert status == 200, body
    assert output(body) == faked
    assert body["toolCalls"] == [{"name": tool, "args": args, "mode": "simulated", "result": faked}]
    assert {"lookup_order", "create_issue"} <= {t["name"] for t in body["declaredTools"]}


def test_with_ratel_wraps_the_target_of_a_handoff_object() -> None:
    billing = Agent[str](name="billing", tools=[lookup_order])
    agent = with_ratel(Agent[str](name="triage", handoffs=[handoff(billing)]))
    handed = agent.handoffs[0]
    assert isinstance(handed, Handoff)
    target = handed._agent_ref() if handed._agent_ref is not None else None
    assert target is not billing
    assert getattr(target, "ratel_catalog", None) == "billing"
    # The original handoff stays as it was.
    assert billing.handoffs == [] and type(billing) is Agent


def test_fake_takes_a_tool_or_a_name() -> None:
    assert fake(lookup_order, {}).tool == "lookup_order"
    assert fake("create_issue", {}).tool == "create_issue"
    with pytest.raises(TypeError):
        fake(42, {})  # type: ignore[arg-type]


def test_exports() -> None:
    assert ratel_ai_openai_agents.__all__ == ["fake", "serve", "with_ratel"]
