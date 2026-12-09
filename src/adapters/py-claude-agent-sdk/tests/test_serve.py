"""`serve(options)` and `with_ratel(options)` with a scripted `query()`.

The "model" calls the tools of the in-process MCP servers through a real MCP client, and fires the
hooks for the other tools, as Claude Code does. No API key is needed.
"""

from __future__ import annotations

import json
import re
from collections.abc import AsyncIterator, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import claude_agent_sdk
import pytest
from claude_agent_sdk import (
    ClaudeAgentOptions,
    HookMatcher,
    ResultMessage,
    create_sdk_mcp_server,
    tool,
)
from mcp import Client
from ratel_ai.serve import ServeHandle
from ratel_ai.tools import ToolFake, agent_run

import ratel_claude_agent_sdk
from ratel_claude_agent_sdk import _runner, fake, serve, with_ratel
from tests._run import close_all, post, start

calls: list[dict[str, Any]] = []


@tool("refund_order", "Refunds an order.", {"order_id": str})
async def refund_order(args: dict[str, Any]) -> dict[str, Any]:
    calls.append(args)
    return {"content": [{"type": "text", "text": f"order {args['order_id']} refunded for real"}]}


def text(value: str) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": value}]}


def agent_options(**extra: Any) -> ClaudeAgentOptions:
    return ClaudeAgentOptions(
        system_prompt="You are the support agent of a web shop.",
        mcp_servers={
            "shop": create_sdk_mcp_server("shop", "2.0.0", tools=[refund_order]),
            "github": {"type": "stdio", "command": "github-mcp"},
        },
        **extra,
    )


@dataclass
class Model:
    """The script of the scripted model, and what it saw."""

    steps: list[dict[str, Any]] = field(default_factory=list)
    prompts: list[Any] = field(default_factory=list)
    options: list[ClaudeAgentOptions] = field(default_factory=list)
    subtype: str = "success"
    structured: Any = None


BASE = {"session_id": "s", "transcript_path": "/tmp/t", "cwd": "/tmp"}


async def fire(hooks: Mapping[Any, list[HookMatcher]] | None, data: dict[str, Any]) -> Any:
    answers = []
    for matcher in (hooks or {}).get(data["hook_event_name"], []):
        for callback in matcher.hooks:
            answers.append(await callback(data, data.get("tool_use_id"), {"signal": None}))  # type: ignore[arg-type]
    return answers[0] if answers else None


def tool_result(result: Any) -> dict[str, Any]:
    """An MCP CallToolResult as the tool result dict of the Claude Agent SDK."""
    dumped = result.model_dump(by_alias=True, exclude_none=True)
    out: dict[str, Any] = {"content": dumped["content"]}
    if dumped.get("isError"):
        out["is_error"] = True
    return out


@pytest.fixture
def model(monkeypatch: pytest.MonkeyPatch) -> Iterator[Model]:
    script = Model()

    async def scripted(*, prompt: Any, options: ClaudeAgentOptions) -> AsyncIterator[Any]:
        if isinstance(prompt, str):
            script.prompts.append([prompt])
        else:
            script.prompts.append([message async for message in prompt])
        script.options.append(options)
        servers: Any = options.mcp_servers
        results: list[Any] = []
        for index, step in enumerate(script.steps):
            if "list" in step:
                async with Client(servers[step["list"]]["instance"]) as client:
                    listed = await client.list_tools()
                results.append(
                    [{"name": t.name, "description": t.description} for t in listed.tools]
                )
                continue
            args = step.get("args", {})
            pre = {
                **BASE,
                "hook_event_name": "PreToolUse",
                "tool_name": step["tool"],
                "tool_input": args,
                "tool_use_id": f"tu_{index}",
            }
            decision = await fire(options.hooks, pre)
            specific = (decision or {}).get("hookSpecificOutput", {})
            if specific.get("permissionDecision") == "deny":
                results.append({"denied": step["tool"]})
                continue
            server, _, name = step["tool"].removeprefix("mcp__").partition("__")
            if step["tool"].startswith("mcp__") and servers[server].get("type") == "sdk":
                async with Client(servers[server]["instance"]) as client:
                    response: Any = tool_result(await client.call_tool(name, args))
            else:
                response = step.get("response")
            await fire(
                options.hooks, {**pre, "hook_event_name": "PostToolUse", "tool_response": response}
            )
            results.append(response)
        yield ResultMessage(
            subtype=script.subtype,
            duration_ms=1,
            duration_api_ms=1,
            is_error=script.subtype != "success",
            num_turns=1,
            session_id="s",
            total_cost_usd=0.25,
            usage={"input_tokens": 100, "output_tokens": 20},
            result=json.dumps(results),
            structured_output=script.structured,
            errors=None if script.subtype == "success" else ["too many turns"],
        )

    monkeypatch.setattr(claude_agent_sdk, "query", scripted)
    calls.clear()
    yield script
    close_all()


def served(
    options: ClaudeAgentOptions,
    *,
    agent: str | None = "support",
    fakes: list[ToolFake] | None = None,
) -> ServeHandle:
    """What `serve` runs, on a free port: `serve_agent(_runner(options, agent), fakes=fakes)`."""
    return start(agent_run(_runner(options, agent), fakes=fakes or []))


def results(body: dict[str, Any]) -> Any:
    return json.loads(body["output"])


REFUND = {"tool": "mcp__shop__refund_order", "args": {"order_id": "42"}}


def test_serve_runs_serve_agent_with_the_options(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    def fake_serve_agent(run: Any, *, fakes: Any, **options: Any) -> None:
        seen.update(run=run, fakes=fakes, options=options)

    monkeypatch.setattr(ratel_claude_agent_sdk, "serve_agent", fake_serve_agent)
    fakes = [fake(refund_order, text("faked"))]
    serve(agent_options(), agent="support", fakes=fakes, port=0)
    assert callable(seen["run"])
    assert seen["fakes"] == fakes
    assert seen["options"] == {"port": 0}


def test_simulated_answers_from_the_fake_of_the_tool_object(model: Model) -> None:
    model.steps = [REFUND]
    handle = served(
        agent_options(),
        fakes=[fake(refund_order, lambda order_id: text(f"refunded {order_id} (fake)"))],
    )
    status, body = post(handle, {"refund_order": {"mode": "simulated"}}, input={"message": "Hi"})
    assert status == 200
    assert results(body) == [text("refunded 42 (fake)")]
    assert body["toolCalls"] == [
        {
            "name": "refund_order",
            "args": {"order_id": "42"},
            "mode": "simulated",
            "result": text("refunded 42 (fake)"),
        }
    ]
    assert [t["name"] for t in body["declaredTools"]] == ["refund_order"]
    assert calls == []
    assert model.prompts == [["Hi"]]


def test_a_fake_by_name(model: Model) -> None:
    model.steps = [REFUND]
    handle = served(agent_options(), fakes=[fake("refund_order", text("by name"))])
    _, body = post(handle, {"refund_order": {"mode": "simulated"}}, input="Refund 42.")
    assert results(body) == [text("by name")]


def test_no_fake_answers_the_model_with_an_error(model: Model) -> None:
    model.steps = [REFUND]
    _, body = post(served(agent_options()), {"refund_order": {"mode": "simulated"}}, input="Hi")
    [answer] = results(body)
    assert answer["is_error"] is True
    assert answer["content"][0]["text"].startswith("no_fake: ")
    assert body["toolCalls"][0]["error"]["code"] == "no_fake"
    assert calls == []


def test_recorded_answers_from_the_fixture_and_no_fixture_without_one(model: Model) -> None:
    model.steps = [REFUND, {"tool": "mcp__shop__refund_order", "args": {"order_id": "7"}}]
    _, body = post(
        served(agent_options()),
        {"refund_order": {"mode": "recorded"}},
        input="Hi",
        fixtures=[{"tool": "refund_order", "args": {"order_id": "42"}, "result": text("rec")}],
    )
    first, second = results(body)
    assert first == text("rec")
    assert second["content"][0]["text"].startswith("no_fixture: ")
    assert calls == []


def test_live_runs_the_real_handler(model: Model) -> None:
    model.steps = [REFUND]
    _, body = post(served(agent_options()), {"refund_order": {"mode": "live"}}, input="Hi")
    assert results(body) == [text("order 42 refunded for real")]
    assert body["toolCalls"][0]["mode"] == "live"
    assert calls == [{"order_id": "42"}]


def test_the_run_description_reaches_the_model_and_the_agent_server_stays(model: Model) -> None:
    model.steps = [{"list": "shop"}]
    options = agent_options()
    handle = served(options)
    _, body = post(
        handle, {"refund_order": {"mode": "simulated", "description": "Refund by id."}}, input="?"
    )
    assert results(body) == [[{"name": "refund_order", "description": "Refund by id."}]]
    _, again = post(handle, {"refund_order": {"mode": "simulated"}}, input="?")
    assert results(again) == [[{"name": "refund_order", "description": "Refunds an order."}]]
    servers: Any = options.mcp_servers
    used: Any = model.options[0].mcp_servers
    assert used["shop"]["instance"] is not servers["shop"]["instance"]


def test_a_built_in_tool_is_denied_unless_the_run_sets_it_live(model: Model) -> None:
    model.steps = [{"tool": "Bash", "args": {"command": "ls"}, "response": {"stdout": "a.txt"}}]
    handle = served(agent_options())
    _, denied = post(handle, {}, input="List the files.")
    assert results(denied) == [{"denied": "Bash"}]
    assert denied["toolCalls"][0]["error"]["code"] == "not_live"
    _, live = post(handle, {"Bash": {"mode": "live"}}, input="List the files.")
    assert results(live) == [{"stdout": "a.txt"}]
    assert live["toolCalls"][0]["mode"] == "live"


def test_an_external_mcp_tool_with_an_in_process_tools_name_is_denied(model: Model) -> None:
    # github has a refund_order too: only shop's is in-process and faked.
    model.steps = [
        {"tool": "mcp__github__refund_order", "args": {"order_id": "42"}, "response": "real"}
    ]
    handle = served(agent_options(), fakes=[fake("refund_order", "faked")])
    _, body = post(handle, {}, input="Refund 42.")
    assert results(body) == [{"denied": "mcp__github__refund_order"}]
    assert [call["name"] for call in body["toolCalls"]] == ["mcp__github__refund_order"]
    assert body["toolCalls"][0]["error"]["code"] == "not_live"


TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"


def test_the_claude_process_continues_the_runs_trace(model: Model) -> None:
    handle = served(agent_options(env={"SHOP": "acme"}))
    post(handle, {}, input="Hi.", traceparent=TRACEPARENT)
    assert model.options[0].env == {"SHOP": "acme", "TRACEPARENT": TRACEPARENT}
    # The options the agent was given stay as they were; a run with no trace sets none.
    post(handle, {}, input="Hi.")
    assert model.options[1].env == {"SHOP": "acme"}


def test_the_claude_agent_sdk_floor_has_every_field_the_adapter_reads() -> None:
    # output_format, ResultMessage.errors (0.1.51) and TRACEPARENT in options.env (0.1.60).
    text = (Path(__file__).parents[1] / "pyproject.toml").read_text()
    floor = re.search(r'"claude-agent-sdk>=([0-9.]+)', text)
    assert floor is not None
    version = tuple(int(part) for part in floor.group(1).split("."))
    assert version >= (0, 1, 60), floor


def test_keeps_external_servers_and_the_agent_hooks(model: Model) -> None:
    async def mine(data: Any, tool_use_id: str | None, context: Any) -> Any:
        return {}

    options = agent_options(hooks={"Stop": [HookMatcher(hooks=[mine])]})
    post(served(options), {}, input="Hi")
    used = model.options[0]
    servers: Any = used.mcp_servers
    assert servers["github"] == {"type": "stdio", "command": "github-mcp"}
    assert used.hooks is not None
    assert used.hooks["Stop"][0].hooks == [mine]
    assert len(used.hooks["PreToolUse"]) == 1


def test_usage_and_cost_go_in_the_run_response(model: Model) -> None:
    _, body = post(served(agent_options()), {}, input="Hi")
    assert body["usage"] == {"inputTokens": 100, "outputTokens": 20, "costUsd": 0.25}


def test_structured_output_when_the_options_set_output_format(model: Model) -> None:
    model.structured = {"refunded": True}
    options = agent_options(output_format={"type": "json_schema", "schema": {"type": "object"}})
    _, body = post(served(options), {}, input="Hi")
    assert body["output"] == {"refunded": True}


def test_an_error_result_fails_the_run(model: Model) -> None:
    model.subtype = "error_max_turns"
    status, body = post(served(agent_options()), {}, input="Hi")
    assert status == 500
    assert "error_max_turns: too many turns" in body["error"]["message"]


def test_messages_system_joins_the_system_prompt_user_makes_the_prompt(model: Model) -> None:
    content = [{"type": "text", "text": "Refund 42."}]
    post(
        served(agent_options()),
        {},
        input={
            "messages": [
                {"role": "system", "content": "Answer in Italian."},
                {"role": "user", "content": "Hi."},
                {"role": "user", "content": content},
            ]
        },
    )
    assert model.options[0].system_prompt == (
        "You are the support agent of a web shop.\n\nAnswer in Italian."
    )
    assert model.prompts[0] == [
        {
            "type": "user",
            "message": {"role": "user", "content": "Hi."},
            "parent_tool_use_id": None,
            "session_id": "default",
        },
        {
            "type": "user",
            "message": {"role": "user", "content": content},
            "parent_tool_use_id": None,
            "session_id": "default",
        },
    ]


def test_an_input_with_assistant_messages_fails(model: Model) -> None:
    status, body = post(
        served(agent_options()),
        {},
        input={
            "messages": [
                {"role": "user", "content": "Hi"},
                {"role": "assistant", "content": "Hello"},
            ]
        },
    )
    assert status == 500
    assert body["error"]["code"] == "invalid_input"


def test_with_ratel_needs_the_agent_name() -> None:
    with pytest.raises(TypeError, match="agent's name"):
        with_ratel(agent_options(), agent="")


async def test_with_ratel_runs_the_tools_as_before_outside_a_run() -> None:
    calls.clear()
    options = with_ratel(agent_options(), agent="support")
    assert options.hooks is not None
    assert len(options.hooks["PreToolUse"]) == 1
    servers: Any = options.mcp_servers
    async with Client(servers["shop"]["instance"]) as client:
        result = tool_result(await client.call_tool("refund_order", {"order_id": "9"}))
    assert result == text("order 9 refunded for real")
    assert calls == [{"order_id": "9"}]


def test_serve_takes_with_ratel_options_and_records_each_call_once(model: Model) -> None:
    model.steps = [REFUND]
    options = with_ratel(agent_options(), agent="support")
    handle = served(options, fakes=[fake(refund_order, text("faked"))])
    _, body = post(handle, {"refund_order": {"mode": "simulated"}}, input="Hi")
    assert len(body["toolCalls"]) == 1
    assert results(body) == [text("faked")]
    assert model.options[0].hooks is not None
    assert len(model.options[0].hooks["PreToolUse"]) == 1


def test_fake_refuses_anything_but_a_tool_or_a_name() -> None:
    with pytest.raises(TypeError, match="takes a tool"):
        fake(object(), text("x"))  # type: ignore[call-overload]


def _search(source: str) -> Any:
    @tool("search", f"Searches {source}.", {"query": str})
    async def search(args: dict[str, Any]) -> dict[str, Any]:
        return text(source)

    return search


def _two_servers_with_search() -> ClaudeAgentOptions:
    return ClaudeAgentOptions(
        mcp_servers={
            "shop": create_sdk_mcp_server(name="shop", tools=[_search("the shop")]),
            "docs": create_sdk_mcp_server(name="docs", tools=[_search("the docs")]),
        }
    )


def test_two_in_process_servers_with_a_tool_of_the_same_name_are_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ratel_claude_agent_sdk, "serve_agent", lambda run, **_: None)
    with pytest.raises(TypeError, match="search.*in-process MCP servers shop and docs"):
        serve(_two_servers_with_search(), agent="support")
    with pytest.raises(TypeError, match="search"):
        with_ratel(_two_servers_with_search(), agent="support")
