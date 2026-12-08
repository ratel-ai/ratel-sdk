"""The core of serve(agent): `ratel_ai.tools` (ratel_tools, the agent catalog, fake, agent_run)."""

from __future__ import annotations

import asyncio
import functools
import json
import subprocess
import sys
import threading
import urllib.request
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Callable

import pytest

import ratel_ai.telemetry as telemetry
from ratel_ai.serve import (
    RunArgs,
    ServeHandle,
    ToolCallError,
    ToolFake,
    record_usage,
    start_server,
    tool,
    use_run_fakes,
)
from ratel_ai.tools import (
    AgentCall,
    FunctionTools,
    ToolFacts,
    _from_text,
    agent_run,
    fake,
    messages_of,
    ratel_tools,
    send_agent_catalog,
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


SCHEMA = {
    "type": "object",
    "properties": {"order_id": {"type": "string"}, "reason": {"type": "string"}},
    "required": ["order_id"],
}


class _Logger:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def emit(self, *, event_name: str, attributes: dict[str, Any]) -> None:
        self.events.append({"event_name": event_name, "attributes": attributes})

    def agents(self) -> list[Any]:
        return [event["attributes"].get("gen_ai.agent.name") for event in self.events]


@pytest.fixture(autouse=True)
def clean(monkeypatch: pytest.MonkeyPatch) -> Iterator[_Logger]:
    logger = _Logger()
    monkeypatch.setattr(telemetry, "_ENABLED", True)
    monkeypatch.setattr(telemetry, "_logger", lambda: logger)
    import ratel_ai.tools as tools_module

    monkeypatch.setattr(tools_module, "_sent_hashes", {})
    monkeypatch.delenv("RATEL_BASE_URL", raising=False)
    monkeypatch.delenv("RATEL_SECRET_NAMES", raising=False)
    calls.clear()
    yield logger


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
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            result: dict[str, Any] = json.loads(res.read())
    except urllib.error.HTTPError as error:
        result = json.loads(error.read())
    return result


FAKES = [fake("refund_order", {"status": "faked"})]


def agent(run: RunArgs) -> Any:
    """An agent whose tools are wrapped inside each run."""
    tools = ratel_tools({"refund_order": refund_order}, fakes=FAKES)
    return tools["refund_order"](order_id="42")


# --- ratel_tools --------------------------------------------------------------------------------


def test_returns_the_shape_it_got_and_leaves_what_it_cannot_read() -> None:
    hooked = ratel_tools([refund_order, "not a tool"])
    assert isinstance(hooked, list)
    assert hooked[1] == "not a tool"
    assert hooked[0] is not refund_order
    assert hooked[0].__name__ == "refund_order"
    assert list(ratel_tools({"refund": refund_order})) == ["refund"]


def test_runs_the_real_tool_outside_a_run() -> None:
    hooked = ratel_tools([refund_order])
    assert hooked[0](order_id="42") == {"order_id": "42", "status": "refunded for real"}


def test_wraps_a_tool_once_when_it_is_wrapped_twice(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        return ratel_tools(ratel_tools([refund_order], fakes=FAKES))[0](order_id="42")

    assert len(post(start(run), {"refund_order": {"mode": "simulated"}})["toolCalls"]) == 1


def test_a_partial_is_named_after_its_function_and_never_runs_live_in_a_simulated_run(
    start: Callable[..., str],
) -> None:
    def run(args: RunArgs) -> Any:
        partial = functools.partial(refund_order, reason="damaged")
        return ratel_tools([partial], fakes=FAKES)[0](order_id="42")

    body = post(start(run), {"refund_order": {"mode": "simulated"}})
    assert body["output"] == {"status": "faked"}
    assert [call["name"] for call in body["toolCalls"]] == ["refund_order"]
    assert calls == []
    assert body["declaredTools"][0]["description"] == "Refunds an order."


def test_a_callable_without_a_name_is_refused_and_never_passes_through() -> None:
    class Refund:
        def __call__(self, order_id: str) -> str:
            return order_id

    with pytest.raises(TypeError, match="mapping"):
        ratel_tools([Refund()])
    # Under a mapping key it has a name.
    hooked = ratel_tools({"refund": Refund()})
    assert hooked["refund"](order_id="42") == "42"


def test_the_adapter_is_the_second_argument() -> None:
    hooked = ratel_tools([refund_order], FunctionTools(), fakes=FAKES)
    assert hooked[0](order_id="42") == {"order_id": "42", "status": "refunded for real"}


# --- the catalog of an agent --------------------------------------------------------------------


def test_sends_nothing_while_wrapping_outside_a_run(clean: _Logger) -> None:
    ratel_tools([refund_order], agent="support")
    assert clean.events == []


def test_the_catalog_goes_out_at_the_first_call_once_with_the_agents_name(
    clean: _Logger,
) -> None:
    hooked = ratel_tools([refund_order], agent="support")
    hooked[0](order_id="1")
    hooked[0](order_id="2")
    assert len(clean.events) == 1
    event = clean.events[0]
    assert event["event_name"] == "ratel.catalog.definition"
    assert event["attributes"]["ratel.catalog.id"] == "refund_order"
    assert event["attributes"]["ratel.catalog.description"] == "Refunds an order."
    assert event["attributes"]["gen_ai.agent.name"] == "support"


def test_send_now_sends_the_catalog_outside_a_run_with_no_call(clean: _Logger) -> None:
    ratel_tools([refund_order], agent="support")
    assert clean.events == []
    ratel_tools([refund_order], agent="support", send_now=True)
    assert [e["attributes"]["gen_ai.agent.name"] for e in clean.events] == ["support"]
    ratel_tools([refund_order], agent="support", send_now=True)
    assert len(clean.events) == 1


def test_the_catalog_goes_out_again_when_it_changes(clean: _Logger) -> None:
    assert send_agent_catalog("support", [{"name": "a", "description": "A."}])
    assert not send_agent_catalog("support", [{"name": "a", "description": "A."}])
    assert send_agent_catalog("support", [{"name": "a", "description": "A, changed."}])
    descriptions = [e["attributes"]["ratel.catalog.description"] for e in clean.events]
    assert descriptions == ["A.", "A, changed."]


def test_one_catalog_per_agent(clean: _Logger) -> None:
    send_agent_catalog("support", [{"name": "a", "description": "A."}])
    send_agent_catalog("billing", [{"name": "a", "description": "A."}])
    assert clean.agents() == ["support", "billing"]


def test_the_catalog_waits_until_telemetry_is_set_up(
    clean: _Logger, monkeypatch: pytest.MonkeyPatch
) -> None:
    hooked = ratel_tools([refund_order], agent="support")
    monkeypatch.setattr(telemetry, "_ENABLED", False)
    hooked[0](order_id="1")
    assert clean.events == []
    monkeypatch.setattr(telemetry, "_ENABLED", True)
    hooked[0](order_id="2")
    assert clean.agents() == ["support"]


def test_inside_a_run_the_catalog_goes_out_at_once_and_the_response_lists_it(
    start: Callable[..., str], clean: _Logger
) -> None:
    def run(args: RunArgs) -> Any:
        ratel_tools([refund_order], agent="support")
        return "ok"

    body = post(start(run), {})
    assert clean.agents() == ["support"]
    assert body["declaredTools"] == [
        {"name": "refund_order", "description": "Refunds an order.", "inputSchema": SCHEMA}
    ]


def test_each_run_lists_the_tools_wrapped_once_outside_the_runs(
    start: Callable[..., str], clean: _Logger
) -> None:
    hooked = ratel_tools([refund_order], agent="support", fakes=FAKES)
    base = start(lambda args: hooked[0](order_id="42"))
    for _ in range(2):
        body = post(base, {"refund_order": {"mode": "simulated"}})
        assert [d["name"] for d in body["declaredTools"]] == ["refund_order"]
    assert len(clean.events) == 1


# --- fake(tool, fn) -----------------------------------------------------------------------------


def test_a_fake_by_the_tool_object_from_the_options(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        fakes = [fake(refund_order, lambda order_id, reason=None: {"order": order_id})]
        return ratel_tools([refund_order], fakes=fakes)[0](order_id="42")

    body = post(start(run), {})
    assert body["output"] == {"order": "42"}
    assert body["toolCalls"][0]["mode"] == "simulated"
    assert calls == []


def test_a_fake_by_name_from_the_runs_fakes(start: Callable[..., str]) -> None:
    hooked = ratel_tools([refund_order])

    def run(args: RunArgs) -> Any:
        use_run_fakes([fake("refund_order", {"status": "by name"})])
        return hooked[0](order_id="42")

    assert post(start(run), {})["output"] == {"status": "by name"}


def test_a_fake_by_the_tool_object_from_the_runs_fakes(start: Callable[..., str]) -> None:
    hooked = ratel_tools([refund_order])

    def run(args: RunArgs) -> Any:
        use_run_fakes([fake(refund_order, {"status": "by object"})])
        return hooked[0](order_id="42")

    assert post(start(run), {})["output"] == {"status": "by object"}


def test_a_fake_of_the_options_wins_over_the_runs(start: Callable[..., str]) -> None:
    hooked = ratel_tools([refund_order], fakes=[fake("refund_order", {"from": "options"})])

    def run(args: RunArgs) -> Any:
        use_run_fakes([fake("refund_order", {"from": "run"})])
        return hooked[0](order_id="42")

    assert post(start(run), {})["output"] == {"from": "options"}


def test_an_async_tool_with_a_fixed_fake(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        hooked = ratel_tools([lookup_order], fakes=[fake(lookup_order, {"status": "faked"})])
        return asyncio.run(hooked[0](order_id="7"))

    assert post(start(run), {})["output"] == {"status": "faked"}
    assert calls == []


def test_a_context_function_takes_its_fake_by_name_from_the_run(
    start: Callable[..., str],
) -> None:
    def load_profile() -> dict[str, Any]:
        raise AssertionError("the real function must not run")

    profile = tool("load_profile", load_profile)

    def run(args: RunArgs) -> Any:
        use_run_fakes([fake("load_profile", {"tier": "gold"})])
        return profile()

    body = post(start(run), {})
    assert body["output"] == {"tier": "gold"}
    assert body["toolCalls"][0]["name"] == "load_profile"


def test_fake_refuses_what_is_not_a_tool_and_fakes_it_did_not_make() -> None:
    with pytest.raises(TypeError):
        fake(42, {})  # type: ignore[call-overload]
    with pytest.raises(TypeError):
        ratel_tools([refund_order], fakes=[{"tool": "x"}])  # type: ignore[list-item]
    assert isinstance(fake("x", 1), ToolFake)


MYPY_SNIPPET = """
from ratel_ai.tools import fake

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

fake(refund, right)
fake(refund, {"status": "faked"})
fake(lookup, right)
fake(refund, wrong_output)  # line 21
fake(refund, wrong_input)  # line 22
fake(refund, 42)  # line 23
fake(lookup, wrong_output)  # line 24
fake("search_docs", [])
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


# --- the modes ----------------------------------------------------------------------------------


def test_simulated_answers_from_the_fake_and_never_runs_the_tool(
    start: Callable[..., str],
) -> None:
    body = post(start(agent), {"refund_order": {"mode": "simulated"}})
    assert body["toolCalls"] == [
        {
            "name": "refund_order",
            "args": {"order_id": "42"},
            "mode": "simulated",
            "result": {"status": "faked"},
        }
    ]
    assert calls == []


def test_recorded_answers_from_the_fixture(start: Callable[..., str]) -> None:
    fixtures = [{"tool": "refund_order", "args": {"order_id": "42"}, "result": {"s": "rec"}}]
    body = post(start(agent), {"refund_order": {"mode": "recorded"}}, fixtures=fixtures)
    assert body["output"] == {"s": "rec"}
    assert calls == []


def test_live_runs_the_tool(start: Callable[..., str]) -> None:
    body = post(start(agent), {"refund_order": {"mode": "live"}})
    assert body["output"] == {"order_id": "42", "status": "refunded for real"}
    assert calls == [{"order_id": "42"}]


def test_no_fake_outside_ratels_run_container(start: Callable[..., str]) -> None:
    def run(args: RunArgs) -> Any:
        try:
            return ratel_tools([refund_order])[0](order_id="42")
        except ToolCallError as error:
            return error.code

    assert post(start(run), {})["output"] == "no_fake"
    assert calls == []


@pytest.fixture
def simulator(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[str]]:
    """A Ratel API that answers each simulate call, on RATEL_BASE_URL, with RATEL_API_KEY set."""
    seen: list[str] = []

    class Simulator(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            seen.append(self.path)
            self.rfile.read(int(self.headers.get("content-length", 0)))
            data = json.dumps({"result": {"status": "simulated by Ratel"}}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args: Any) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), Simulator)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("RATEL_BASE_URL", f"http://127.0.0.1:{server.server_port}/api/v1")
    monkeypatch.setenv("RATEL_API_KEY", "rtl_project-key")
    try:
        yield seen
    finally:
        server.shutdown()
        server.server_close()


def test_no_fake_in_a_local_run_with_base_url_and_api_key_set(
    start: Callable[..., str], simulator: list[str]
) -> None:
    def run(args: RunArgs) -> Any:
        try:
            return ratel_tools([refund_order])[0](order_id="42")
        except ToolCallError as error:
            return error.code

    assert post(start(run), {})["output"] == "no_fake"
    assert simulator == []
    assert calls == []


def test_asks_ratels_simulator_in_ratels_run_container(
    start: Callable[..., str], simulator: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    seen = simulator
    # Ratel sets it in each run container, empty when the agent has no secrets.
    monkeypatch.setenv("RATEL_SECRET_NAMES", "")
    body = post(start(lambda args: ratel_tools([refund_order])[0](order_id="42")), {})
    assert body["output"] == {"status": "simulated by Ratel"}
    assert seen == ["/api/v1/sandbox-runs/r/simulate"]
    assert calls == []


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


# --- agent_run ----------------------------------------------------------------------------------


def test_messages_of_reads_the_standard_input() -> None:
    messages = [{"role": "system", "content": "Be brief."}, {"role": "user", "content": "Hi"}]
    assert messages_of({"messages": messages}) == messages
    assert messages_of({"message": "Hi"}) == [{"role": "user", "content": "Hi"}]
    assert messages_of("Hi") == [{"role": "user", "content": "Hi"}]
    for bad in (42, {"messages": [{"role": "robot", "content": "x"}]}):
        with pytest.raises(ToolCallError) as error:
            messages_of(bad)
        assert error.value.code == "invalid_input"


def test_agent_run_gives_the_agent_its_messages_params_and_fakes(
    start: Callable[..., str],
) -> None:
    def load_profile() -> dict[str, Any]:
        return {"tier": "real"}

    profile = tool("load_profile", load_profile)
    seen: list[AgentCall] = []

    def reply(call: AgentCall) -> Any:
        seen.append(call)
        record_usage(input_tokens=3, output_tokens=2)
        return {"profile": profile(), "last": call.messages[-1]["content"]}

    traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    base = start(agent_run(reply, fakes=[fake("load_profile", {"tier": "gold"})]))
    body = post(
        base,
        {},
        input={"message": "Refund order 42."},
        params={"tone": "brief"},
        traceparent=traceparent,
    )
    assert body["output"] == {"profile": {"tier": "gold"}, "last": "Refund order 42."}
    assert body["usage"] == {"inputTokens": 3, "outputTokens": 2}
    assert seen[0].params == {"tone": "brief"}
    assert seen[0].run_id == "r"
    assert seen[0].traceparent == traceparent


def test_agent_run_awaits_an_async_agent(start: Callable[..., str]) -> None:
    async def reply(call: AgentCall) -> Any:
        return call.messages

    body = post(start(agent_run(reply)), {}, input="Hi")
    assert body["output"] == [{"role": "user", "content": "Hi"}]


TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"


def _trace_id() -> str:
    from opentelemetry import trace

    return format(trace.get_current_span().get_span_context().trace_id, "032x")


@pytest.mark.parametrize("kind", ["sync", "async"])
def test_agent_run_continues_the_runs_trace(start: Callable[..., str], kind: str) -> None:
    def sync_run(call: AgentCall) -> Any:
        return _trace_id()

    async def async_run(call: AgentCall) -> Any:
        return _trace_id()

    run = sync_run if kind == "sync" else async_run
    body = post(start(agent_run(run)), {}, input="Hi", traceparent=TRACEPARENT)
    assert body["output"] == "4bf92f3577b34da6a3ce929d0e0e4736"
    # Without one, the run starts no trace of its own.
    assert post(start(agent_run(run)), {}, input="Hi")["output"] == "0" * 32


def test_agent_run_refuses_an_input_it_cannot_read(start: Callable[..., str]) -> None:
    body = post(start(agent_run(lambda call: "never")), {}, input=42)
    assert body["error"]["code"] == "invalid_input"


# --- the package --------------------------------------------------------------------------------


# A meta path finder that makes `ratel_ai._native` impossible to import, as on a platform with no
# prebuilt wheel: the shipped package, not a copy of its modules.
NO_NATIVE = (
    "import sys\n"
    "class NoNative:\n"
    "    def find_spec(self, name, path=None, target=None):\n"
    "        if name == 'ratel_ai._native':\n"
    "            raise ModuleNotFoundError(\"No module named 'ratel_ai._native'\")\n"
    "sys.meta_path.insert(0, NoNative())\n"
)


def test_never_loads_the_native_engine() -> None:
    script = NO_NATIVE + (
        "import ratel_ai\n"
        "from ratel_ai.serve import serve\n"
        "from ratel_ai.tools import ratel_tools\n"
        "def refund_order(order_id: str) -> dict:\n"
        "    return {'order_id': order_id}\n"
        "hooked = ratel_tools([refund_order], agent='support')\n"
        "assert hooked[0](order_id='1') == {'order_id': '1'}\n"
        "assert 'ratel_ai._native' not in sys.modules\n"
        "assert 'ratel_ai.catalog' not in sys.modules\n"
        "print('ok')\n"
    )
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True)
    assert result.stdout.strip() == "ok", result.stderr


def test_the_package_root_loads_its_exports_on_first_use() -> None:
    import ratel_ai

    assert ratel_ai.ToolCatalog.__name__ == "ToolCatalog"
    assert ratel_ai.SearchHit.__name__ == "SearchHit"
    assert all(hasattr(ratel_ai, name) for name in ratel_ai.__all__)
    with pytest.raises(AttributeError):
        _ = ratel_ai.no_such_name  # type: ignore[attr-defined]


def test_reads_pep_604_hints_from_their_text() -> None:
    assert _from_text("str | None") is str
    assert _from_text("Optional[int]") is int
    assert _from_text("list[str]") is list
    assert _from_text("str | int") is Any
