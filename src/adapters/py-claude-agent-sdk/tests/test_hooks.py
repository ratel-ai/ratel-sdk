"""`ratel_hooks()`: the built-in tools and the tools of external MCP servers, live or denied."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Any

import pytest
from claude_agent_sdk import HookMatcher, tool
from ratel_ai.serve import RunArgs
from ratel_ai.tools import ratel_tools

from ratel_claude_agent_sdk import INTERNAL_TOOLS, claude_agent_sdk, ratel_hooks
from tests._run import close_all, run_once

BASE = {"session_id": "s", "transcript_path": "/tmp/t", "cwd": "/tmp"}
BASH = {"command": "rm -rf build"}


@pytest.fixture(autouse=True)
def clean() -> Iterator[None]:
    yield
    close_all()


async def fire(hooks: Mapping[Any, list[HookMatcher]], data: dict[str, Any]) -> Any:
    """Fire one event of the hooks, as Claude Code does. Returns the first answer."""
    answers = []
    for matcher in hooks.get(data["hook_event_name"], []):
        for callback in matcher.hooks:
            answers.append(await callback(data, data.get("tool_use_id"), {"signal": None}))  # type: ignore[arg-type]
    return answers[0]


def pre(name: str, tool_input: dict[str, Any], tool_use_id: str = "tu_1") -> dict[str, Any]:
    return {
        **BASE,
        "hook_event_name": "PreToolUse",
        "tool_name": name,
        "tool_input": tool_input,
        "tool_use_id": tool_use_id,
    }


def after(event: str, name: str, tool_input: dict[str, Any], **extra: Any) -> dict[str, Any]:
    return {
        **BASE,
        "hook_event_name": event,
        "tool_name": name,
        "tool_input": tool_input,
        "tool_use_id": "tu_1",
        **extra,
    }


def denial(answer: Any) -> dict[str, Any]:
    output: dict[str, Any] = answer["hookSpecificOutput"]
    assert output["hookEventName"] == "PreToolUse"
    assert output["permissionDecision"] == "deny"
    return output


async def test_does_nothing_outside_a_run() -> None:
    assert await fire(ratel_hooks(), pre("Bash", BASH)) == {}


def test_live_goes_ahead_and_records_the_real_result() -> None:
    async def run(_: RunArgs) -> Any:
        hooks = ratel_hooks()
        decision = await fire(hooks, pre("Bash", BASH))
        response = {"stdout": "done", "exitCode": 0}
        await fire(hooks, after("PostToolUse", "Bash", BASH, tool_response=response))
        return decision

    _, body = run_once(run, {"Bash": {"mode": "live"}})
    assert body["output"] == {}
    assert body["toolCalls"] == [
        {"name": "Bash", "args": BASH, "mode": "live", "result": {"stdout": "done", "exitCode": 0}}
    ]


def test_a_live_call_that_fails_is_tool_failed() -> None:
    async def run(_: RunArgs) -> Any:
        hooks = ratel_hooks()
        await fire(hooks, pre("Bash", BASH))
        await fire(hooks, after("PostToolUseFailure", "Bash", BASH, error="exit code 1"))

    _, body = run_once(run, {"Bash": {"mode": "live"}})
    assert body["toolCalls"][0]["mode"] == "live"
    assert body["toolCalls"][0]["error"]["code"] == "tool_failed"
    assert "exit code 1" in body["toolCalls"][0]["error"]["message"]


@pytest.mark.parametrize("tools", [{"Bash": {"mode": "simulated"}}, {}])
def test_simulated_the_default_is_denied_with_the_reason(tools: dict[str, Any]) -> None:
    async def run(_: RunArgs) -> Any:
        return await fire(ratel_hooks(), pre("Bash", BASH))

    _, body = run_once(run, tools)
    reason = denial(body["output"])["permissionDecisionReason"]
    assert "sets the tool Bash to mode simulated" in reason
    assert "runs only in mode live" in reason
    [call] = body["toolCalls"]
    assert (call["name"], call["args"], call["mode"]) == ("Bash", BASH, "simulated")
    assert call["error"]["code"] == "not_live"


def test_recorded_is_denied() -> None:
    async def run(_: RunArgs) -> Any:
        return await fire(ratel_hooks(), pre("WebFetch", {"url": "x"}))

    _, body = run_once(run, {"WebFetch": {"mode": "recorded"}})
    assert "mode recorded" in denial(body["output"])["permissionDecisionReason"]
    assert body["toolCalls"][0]["mode"] == "recorded"
    assert body["toolCalls"][0]["error"]["code"] == "no_fixture"


def test_external_mcp_tools_go_by_the_name_the_model_sees() -> None:
    name = "mcp__github__create_issue"

    async def run(_: RunArgs) -> Any:
        return await fire(ratel_hooks(), pre(name, {"title": "t"}))

    _, denied = run_once(run, {})
    denial(denied["output"])
    assert denied["toolCalls"][0]["name"] == name

    _, live = run_once(run, {name: {"mode": "live"}})
    assert live["output"] == {}


def test_leaves_the_tools_of_ratel_tools_to_their_own_handlers() -> None:
    @tool("refund_order", "Refunds an order.", {"id": str})
    async def refund_order(args: dict[str, Any]) -> dict[str, Any]:
        return {"content": []}

    async def run(_: RunArgs) -> Any:
        ratel_tools([refund_order], claude_agent_sdk())
        hooks = ratel_hooks(in_process=["mcp__shop__refund_order"])
        return await fire(hooks, pre("mcp__shop__refund_order", {"id": "1"}))

    _, body = run_once(run, {})
    assert body["output"] == {}
    assert body.get("toolCalls", []) == []


def test_in_process_tools_match_by_the_full_name_server_and_tool() -> None:
    @tool("search", "Search.", {})
    async def search(args: dict[str, Any]) -> dict[str, Any]:
        return {"content": []}

    async def run(_: RunArgs) -> Any:
        # Another agent of the process wraps a tool named search: it changes nothing here.
        ratel_tools([search], claude_agent_sdk())
        hooks = ratel_hooks(in_process=["mcp__shop__search", "mcp__my__shop__lookup"])
        return [
            await fire(hooks, pre("mcp__shop__search", {})),
            await fire(hooks, pre("mcp__my__shop__lookup", {})),
            await fire(hooks, pre("mcp__github__search", {"q": "x"}, "tu_2")),
        ]

    _, body = run_once(run, {})
    assert body["output"][:2] == [{}, {}]
    denial(body["output"][2])
    assert [call["name"] for call in body["toolCalls"]] == ["mcp__github__search"]
    assert body["toolCalls"][0]["error"]["code"] == "not_live"


def test_internal_tools_go_ahead_unrecorded() -> None:
    assert "ToolSearch" in INTERNAL_TOOLS

    async def run(_: RunArgs) -> Any:
        hooks = ratel_hooks()
        return [await fire(hooks, pre("TodoWrite", {})), await fire(hooks, pre("ToolSearch", {}))]

    _, body = run_once(run, {})
    assert body["output"] == [{}, {}]
    assert body.get("toolCalls", []) == []

    async def strict(_: RunArgs) -> Any:
        return await fire(ratel_hooks(internal=()), pre("TodoWrite", {}))

    _, body = run_once(strict, {})
    denial(body["output"])


def test_keeps_the_hooks_it_is_given_after_its_own() -> None:
    async def mine(data: Any, tool_use_id: str | None, context: Any) -> dict[str, Any]:
        return {"systemMessage": "mine"}

    given: dict[str, Any] = {
        "PreToolUse": [HookMatcher(matcher="Bash", hooks=[mine])],  # type: ignore[list-item]
        "Stop": [HookMatcher(hooks=[mine])],  # type: ignore[list-item]
    }
    hooks = ratel_hooks(given)
    assert len(hooks["PreToolUse"]) == 2
    assert hooks["PreToolUse"][1].hooks[0] is mine
    assert hooks["Stop"][0].hooks[0] is mine
    assert sorted(hooks) == ["PostToolUse", "PostToolUseFailure", "PreToolUse", "Stop"]
