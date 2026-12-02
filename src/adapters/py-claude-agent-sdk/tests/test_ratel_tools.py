"""`ratel_tools(tools, claude_agent_sdk())`: an in-process MCP server's tools in each mode."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from claude_agent_sdk import SdkMcpTool, create_sdk_mcp_server, tool
from ratel_ai.serve import RunArgs, _clear_declared_tools, declared_tools
from ratel_ai.tools import ratel_tools

from ratel_claude_agent_sdk import claude_agent_sdk
from tests._run import close_all, run_once

calls: list[dict[str, Any]] = []


@tool("refund_order", "Refunds an order.", {"order_id": str})
async def refund_order(args: dict[str, Any]) -> dict[str, Any]:
    calls.append(args)
    return {"content": [{"type": "text", "text": f"order {args['order_id']} refunded for real"}]}


FAKES: dict[str, Any] = {"refund_order": lambda order_id: {"status": "faked", "order_id": order_id}}


def agent(**options: Any) -> Any:
    """Build the tools inside the run, as the lift recipe says, and call the refund once."""

    async def run(_: RunArgs) -> Any:
        [hooked] = ratel_tools([refund_order], claude_agent_sdk(), **options)
        return await hooked.handler({"order_id": "42"})

    return run


@pytest.fixture(autouse=True)
def clean() -> Iterator[None]:
    import ratel_ai.tools as core

    core._emitted_hashes.clear()
    _clear_declared_tools()
    calls.clear()
    yield
    close_all()
    _clear_declared_tools()


def test_keeps_the_shape_and_declares_the_json_schema() -> None:
    [hooked] = ratel_tools([refund_order], claude_agent_sdk())
    assert isinstance(hooked, SdkMcpTool)
    assert hooked is not refund_order
    assert (hooked.name, hooked.input_schema) == ("refund_order", refund_order.input_schema)
    assert declared_tools() == [
        {
            "name": "refund_order",
            "description": "Refunds an order.",
            "inputSchema": {
                "type": "object",
                "properties": {"order_id": {"type": "string"}},
                "required": ["order_id"],
            },
        }
    ]


async def test_runs_the_real_handler_outside_a_run() -> None:
    [hooked] = ratel_tools([refund_order], claude_agent_sdk(), fakes=FAKES)
    result = await hooked.handler({"order_id": "7"})
    assert result == {"content": [{"type": "text", "text": "order 7 refunded for real"}]}
    assert calls == [{"order_id": "7"}]


def test_simulated_answers_from_the_fake_as_text() -> None:
    status, body = run_once(agent(fakes=FAKES), {"refund_order": {"mode": "simulated"}})
    assert status == 200
    assert body["output"] == {
        "content": [{"type": "text", "text": '{"status": "faked", "order_id": "42"}'}]
    }
    assert body["toolCalls"] == [
        {
            "name": "refund_order",
            "args": {"order_id": "42"},
            "mode": "simulated",
            "result": {"status": "faked", "order_id": "42"},
        }
    ]
    assert calls == []


def test_a_fake_tool_result_goes_as_it_is() -> None:
    answer = {"content": [{"type": "text", "text": "from the fake"}]}
    run = agent(fakes={"refund_order": answer})
    _, body = run_once(run, {"refund_order": {"mode": "simulated"}})
    assert body["output"] == answer


def test_no_fake_answers_the_model_with_an_error() -> None:
    status, body = run_once(agent(), {"refund_order": {"mode": "simulated"}})
    assert status == 200
    assert body["output"]["is_error"] is True
    assert body["output"]["content"][0]["text"].startswith("no_fake: ")
    assert body["toolCalls"][0]["error"]["code"] == "no_fake"
    assert calls == []


def test_recorded_answers_from_the_fixture() -> None:
    recorded = {"content": [{"type": "text", "text": "recorded refund"}]}
    _, body = run_once(
        agent(fakes=FAKES),
        {"refund_order": {"mode": "recorded"}},
        fixtures=[{"tool": "refund_order", "args": {"order_id": "42"}, "result": recorded}],
    )
    assert body["output"] == recorded
    assert body["toolCalls"][0]["mode"] == "recorded"
    assert calls == []


def test_no_fixture_answers_the_model_with_an_error() -> None:
    _, body = run_once(agent(fakes=FAKES), {"refund_order": {"mode": "recorded"}})
    assert body["output"]["is_error"] is True
    assert body["output"]["content"][0]["text"].startswith("no_fixture: ")
    assert body["toolCalls"][0]["error"]["code"] == "no_fixture"
    assert calls == []


def test_live_runs_the_real_handler() -> None:
    _, body = run_once(agent(fakes=FAKES), {"refund_order": {"mode": "live"}})
    assert body["output"]["content"][0]["text"] == "order 42 refunded for real"
    assert body["toolCalls"][0]["mode"] == "live"
    assert calls == [{"order_id": "42"}]


def test_sets_the_description_a_run_asks_for_that_run_only() -> None:
    async def run(_: RunArgs) -> Any:
        return [t.description for t in ratel_tools([refund_order], claude_agent_sdk())]

    _, body = run_once(
        run, {"refund_order": {"mode": "simulated", "description": "Refund a paid order."}}
    )
    assert body["output"] == ["Refund a paid order."]
    assert ratel_tools([refund_order], claude_agent_sdk())[0].description == "Refunds an order."


async def test_runs_a_tool_outside_the_framework_for_discovery() -> None:
    result = await claude_agent_sdk().execute(refund_order, {"order_id": "9"})
    assert result == {"content": [{"type": "text", "text": "order 9 refunded for real"}]}


def test_create_sdk_mcp_server_takes_the_tools() -> None:
    server = create_sdk_mcp_server("shop", tools=ratel_tools([refund_order], claude_agent_sdk()))
    assert server["type"] == "sdk"
    assert server["name"] == "shop"
