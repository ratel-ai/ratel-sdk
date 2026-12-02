"""The tools hook: `ratel_ai.tools.ratel_tools`."""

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
from ratel_ai.tools import FunctionTools, ToolFacts, _from_text, discovery_ready, ratel_tools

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


def test_declares_the_full_definitions_once(clean: _Logger) -> None:
    ratel_tools([refund_order])
    ratel_tools([refund_order])
    schema = {
        "type": "object",
        "properties": {"order_id": {"type": "string"}, "reason": {"type": "string"}},
        "required": ["order_id"],
    }
    assert declared_tools() == [
        {"name": "refund_order", "description": "Refunds an order.", "inputSchema": schema}
    ]
    assert len(clean.events) == 1
    event = clean.events[0]
    assert event["event_name"] == "ratel.catalog.definition"
    assert event["attributes"]["ratel.catalog.kind"] == "tool"
    assert event["attributes"]["ratel.catalog.id"] == "refund_order"
    assert event["attributes"]["ratel.catalog.description"] == "Refunds an order."


def test_declares_nothing_with_declare_false(clean: _Logger) -> None:
    ratel_tools([refund_order], declare=False)
    assert declared_tools() == []
    assert clean.events == []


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


def test_never_loads_the_native_engine_without_discovery(tmp_path: Path) -> None:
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


async def test_discovery_registers_the_tools_in_the_given_catalog() -> None:
    from ratel_ai import ratel

    core = ratel()
    hooked = ratel_tools([refund_order], discovery=core)
    await discovery_ready(hooked)
    assert core.tools.has("refund_order")
    assert await core.tools.invoke("refund_order", {"order_id": "42"}) == {
        "order_id": "42",
        "status": "refunded for real",
    }


async def test_without_discovery_no_catalog_has_the_tools() -> None:
    from ratel_ai import ratel

    core = ratel()
    await discovery_ready(ratel_tools([refund_order]))
    assert not core.tools.has("refund_order")


def test_discovery_needs_an_adapter_that_runs_a_tool() -> None:
    from ratel_ai import ratel

    with pytest.raises(TypeError, match="needs an adapter with execute"):
        ratel_tools([_Object("refund_order", refund_order)], _NoDescribe(), discovery=ratel())  # type: ignore[arg-type]
