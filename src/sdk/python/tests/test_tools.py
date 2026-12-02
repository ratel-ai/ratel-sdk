"""The tools hook: `ratel_ai.tools.hook_tool` and `ratel_tools`."""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import sys
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Callable

import pytest

import ratel_ai.telemetry as telemetry
from ratel_ai.serve import (
    RunArgs,
    ServeHandle,
    ToolCallError,
    _clear_declared_tools,
    declared_tools,
    start_server,
)
from ratel_ai.tools import (
    FunctionTools,
    ToolFacts,
    _clear_pending,
    _from_text,
    flush_tool_definitions,
    hook_tool,
    ratel_tools,
)

PACKAGE = Path(__file__).resolve().parents[1] / "ratel_ai"

calls: list[dict[str, Any]] = []


def refund_order(order_id: str, reason: str | None = None) -> dict[str, Any]:
    """Refunds an order."""
    calls.append({"order_id": order_id})
    return {"order_id": order_id, "status": "refunded for real"}


async def lookup_order(order_id: str) -> dict[str, Any]:
    """Finds an order."""
    calls.append({"lookup": order_id})
    return {"order_id": order_id, "status": "shipped"}


class _Logger:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def emit(self, *, event_name: str, attributes: dict[str, Any]) -> None:
        self.events.append({"event_name": event_name, "attributes": attributes})


@pytest.fixture(autouse=True)
def clean(monkeypatch: pytest.MonkeyPatch) -> Iterator[_Logger]:
    logger = _Logger()
    monkeypatch.setattr(telemetry, "_ENABLED", True)
    monkeypatch.setattr(telemetry, "_logger", lambda: logger)
    import ratel_ai.tools as tools_module

    monkeypatch.setattr(tools_module, "_emitted_hashes", {})
    _clear_pending()
    _clear_declared_tools()
    calls.clear()
    yield logger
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


def post(base: str, tools: dict[str, Any], **extra: Any) -> dict[str, Any]:
    body = {"v": 1, "runId": "r", "input": {}, "params": {}, "tools": tools, "fixtures": []}
    body.update(extra)
    req = urllib.request.Request(
        base + "/ratel/run",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as res:
        result: dict[str, Any] = json.loads(res.read())
        return result


FAKES = {"refund_order": {"status": "faked"}}


def agent(run: RunArgs) -> Any:
    """An agent built inside each run, as the lift recipe says."""
    tools = ratel_tools({"refund_order": refund_order}, fakes=FAKES)
    return tools["refund_order"](order_id="42")


def test_returns_the_shape_it_got_and_leaves_what_it_cannot_read() -> None:
    hooked = ratel_tools([refund_order, "not a tool"])
    assert isinstance(hooked, list)
    assert hooked[1] == "not a tool"
    assert hooked[0] is not refund_order
    assert hooked[0].__name__ == "refund_order"
    assert list(ratel_tools({"refund": refund_order})) == ["refund"]


def test_keeps_the_definitions_in_the_registry_and_sends_nothing_while_hooking(
    clean: _Logger,
) -> None:
    ratel_tools([refund_order])
    schema = {
        "type": "object",
        "properties": {"order_id": {"type": "string"}, "reason": {"type": "string"}},
        "required": ["order_id"],
    }
    assert declared_tools() == [
        {"name": "refund_order", "description": "Refunds an order.", "inputSchema": schema}
    ]
    assert clean.events == []


def test_flushes_each_definition_once(clean: _Logger) -> None:
    first = ratel_tools([refund_order])
    second = ratel_tools([refund_order])
    first[0](order_id="1")
    second[0](order_id="2")
    flush_tool_definitions()
    assert len(clean.events) == 1
    event = clean.events[0]
    assert event["event_name"] == "ratel.catalog.definition"
    assert event["attributes"]["ratel.catalog.kind"] == "tool"
    assert event["attributes"]["ratel.catalog.id"] == "refund_order"
    assert event["attributes"]["ratel.catalog.description"] == "Refunds an order."


def test_keeps_the_definitions_until_telemetry_is_set_up(
    clean: _Logger, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(telemetry, "_ENABLED", False)
    ratel_tools([refund_order])[0](order_id="1")
    assert clean.events == []
    monkeypatch.setattr(telemetry, "_ENABLED", True)
    flush_tool_definitions()
    assert [e["attributes"]["ratel.catalog.id"] for e in clean.events] == ["refund_order"]


def test_wraps_a_tool_once_when_it_is_hooked_twice(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        hooked = ratel_tools(ratel_tools([refund_order], fakes=FAKES))
        return hooked[0](order_id="42")

    assert len(post(start(run), {"refund_order": {"mode": "simulated"}})["toolCalls"]) == 1


def test_hook_tool_hooks_one_function_with_its_fake(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        refund = hook_tool(refund_order, fake=lambda order_id, reason=None: {"order": order_id})
        return refund(order_id="42")

    body = post(start(run), {"refund_order": {"mode": "simulated"}})
    assert body["output"] == {"order": "42"}
    assert body["toolCalls"][0]["name"] == "refund_order"
    assert calls == []


def test_hook_tool_takes_a_name_and_a_fixed_fake_for_an_async_tool(
    start: Callable[..., str],
) -> None:
    def run(args: RunArgs) -> Any:
        lookup = hook_tool(lookup_order, fake={"status": "faked"}, name="find_order")
        return asyncio.run(lookup(order_id="7"))

    body = post(start(run), {"find_order": {"mode": "simulated"}})
    assert body["output"] == {"status": "faked"}
    assert [tool["name"] for tool in body["declaredTools"]] == ["find_order"]


MYPY_SNIPPET = """
from ratel_ai.tools import hook_tool

def refund(order_id: str) -> dict[str, str]:
    return {"order_id": order_id}

async def lookup(order_id: str) -> dict[str, str]:
    return {"order_id": order_id}

def right(order_id: str) -> dict[str, str]:
    return {"status": "faked"}

def wrong_output(order_id: str) -> int:
    return 1

def wrong_input(order: int) -> dict[str, str]:
    return {}

hook_tool(refund, fake=right)
hook_tool(refund, fake={"status": "faked"})
hook_tool(lookup, fake=right)
hook_tool(refund, fake=wrong_output)  # line 21
hook_tool(refund, fake=wrong_input)  # line 22
hook_tool(refund, fake=42)  # line 23
hook_tool(lookup, fake=wrong_output)  # line 24
"""


def test_mypy_rejects_a_fake_of_the_wrong_shape(tmp_path: Path) -> None:
    mypy = Path(sys.executable).with_name("mypy")
    if not mypy.exists():
        pytest.skip("mypy is not installed")
    snippet = tmp_path / "fakes.py"
    snippet.write_text(MYPY_SNIPPET.lstrip())
    result = subprocess.run(
        [str(mypy), "--strict", "--no-incremental", str(snippet)],
        capture_output=True,
        text=True,
        cwd=PACKAGE.parent,
    )
    lines = {
        int(line.split(":")[1])
        for line in result.stdout.splitlines()
        if line.startswith(str(snippet)) and ": error:" in line
    }
    assert lines == {21, 22, 23, 24}, result.stdout


def test_runs_the_real_tool_outside_a_run() -> None:
    hooked = ratel_tools([refund_order])
    assert hooked[0](order_id="42") == {"order_id": "42", "status": "refunded for real"}


def test_simulated_answers_from_the_fake_and_never_runs_the_tool(
    start: Callable[..., str],
) -> None:
    body = post(start(agent), {"refund_order": {"mode": "simulated"}})
    assert body["output"] == {"status": "faked"}
    assert body["toolCalls"] == [
        {
            "name": "refund_order",
            "args": {"order_id": "42"},
            "mode": "simulated",
            "result": {"status": "faked"},
        }
    ]
    assert calls == []


def test_simulated_with_no_fake_fails_with_no_fake(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        try:
            return ratel_tools([refund_order])[0](order_id="42")
        except ToolCallError as error:
            return error.code

    assert post(start(run), {})["output"] == "no_fake"
    assert calls == []


def test_recorded_answers_from_the_fixture(start: Callable[..., str]) -> None:
    fixtures = [{"tool": "refund_order", "args": {"order_id": "42"}, "result": {"s": "rec"}}]
    body = post(start(agent), {"refund_order": {"mode": "recorded"}}, fixtures=fixtures)
    assert body["output"] == {"s": "rec"}
    assert body["toolCalls"][0]["mode"] == "recorded"
    assert calls == []


def test_live_runs_the_tool(start: Callable[..., str]) -> None:
    body = post(start(agent), {"refund_order": {"mode": "live"}})
    assert body["output"] == {"order_id": "42", "status": "refunded for real"}
    assert body["toolCalls"][0]["mode"] == "live"
    assert calls == [{"order_id": "42"}]


def test_an_async_tool_with_a_fixed_fake(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        hooked = ratel_tools([lookup_order], fakes={"lookup_order": {"status": "faked"}})
        return asyncio.run(hooked[0](order_id="7"))

    assert post(start(run), {"lookup_order": {"mode": "simulated"}})["output"] == {
        "status": "faked"
    }
    assert calls == []


def test_the_run_response_lists_the_declared_tools(start: Callable[..., str]) -> None:
    body = post(start(agent), {"refund_order": {"mode": "simulated"}})
    assert [tool["name"] for tool in body["declaredTools"]] == ["refund_order"]


def test_sets_the_description_that_the_run_sets(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        return ratel_tools([refund_order], fakes=FAKES)[0].__doc__

    setting = {"refund_order": {"mode": "simulated", "description": "Refunds a paid order."}}
    body = post(start(run), setting)
    assert body["output"] == "Refunds a paid order."
    assert body["declaredTools"][0]["description"] == "Refunds an order."
    assert refund_order.__doc__ == "Refunds an order."


class _Object:
    def __init__(self, name: str, function: Callable[..., Any]) -> None:
        self.name = name
        self.description = "An object tool."
        self.function = function


class _NoDescribe:
    def read(self, tool: _Object, key: str | None) -> ToolFacts | None:
        return ToolFacts(name=tool.name, description=tool.description)

    def wrap(self, tool: _Object, modes: Callable[..., Any]) -> _Object:
        return _Object(tool.name, modes(tool.function))


def test_a_framework_mapping_without_describe_refuses_an_override(
    start: Callable[..., str],
) -> None:
    def run(args: RunArgs) -> Any:
        try:
            ratel_tools([_Object("refund_order", refund_order)], _NoDescribe())  # type: ignore[arg-type]
        except ToolCallError as error:
            return error.code
        return "applied"

    setting = {"refund_order": {"mode": "simulated", "description": "Other."}}
    assert post(start(run), setting)["output"] == "override_unsupported"


def test_a_framework_mapping_wraps_the_function_the_framework_calls(
    start: Callable[..., str],
) -> None:
    def run(args: RunArgs) -> Any:
        hooked = ratel_tools(
            [_Object("refund_order", refund_order)],
            _NoDescribe(),  # type: ignore[arg-type]
            fakes=FAKES,
        )
        return hooked[0].function(order_id="42")

    assert post(start(run), {"refund_order": {"mode": "simulated"}})["output"] == {
        "status": "faked"
    }


def test_never_loads_the_native_engine(tmp_path: Path) -> None:
    package = tmp_path / "ratel_ai"
    package.mkdir()
    (package / "__init__.py").write_text("")
    for module in ("serve.py", "tools.py"):
        shutil.copy(PACKAGE / module, package / module)
    script = (
        "import sys\n"
        f"sys.path.insert(0, {str(tmp_path)!r})\n"
        "from ratel_ai.tools import ratel_tools\n"
        "def refund_order(order_id: str) -> dict:\n"
        "    return {'order_id': order_id}\n"
        "hooked = ratel_tools([refund_order])\n"
        "assert hooked[0](order_id='1') == {'order_id': '1'}\n"
        "assert 'ratel_ai._native' not in sys.modules\n"
        "assert 'ratel_ai.catalog' not in sys.modules\n"
        "print('ok')\n"
    )
    result = subprocess.run(
        [sys.executable, "-I", "-c", script], cwd=tmp_path, capture_output=True, text=True
    )
    assert result.stdout.strip() == "ok", result.stderr


def test_the_adapter_is_the_second_argument() -> None:
    hooked = ratel_tools([refund_order], FunctionTools(), fakes=FAKES)
    assert hooked[0](order_id="42") == {"order_id": "42", "status": "refunded for real"}


def test_reads_pep_604_hints_from_their_text() -> None:
    assert _from_text("str | None") is str
    assert _from_text("Optional[int]") is int
    assert _from_text("list[str]") is list
    assert _from_text("str | int") is Any
