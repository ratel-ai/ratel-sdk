"""Make the Docker image of a Python agent answer the Ratel run contract (`protocol/sandbox/v1`).

Standard library only: this module never loads the native module of `ratel_ai`, so a slim
image can use it alone. It mirrors `@ratel-ai/sdk/serve` of the TypeScript SDK.

```python
from ratel_ai.serve import serve, tool

refund_order = tool("refund_order", execute=refund, fake=lambda order_id: {"refunded": order_id})
serve(lambda args: agent.reply(args.input, model=args.params["model"]))
```

`serve(run)` answers `GET /ratel/health` and `POST /ratel/run` on `$PORT` (default 8080). A tool
of `tool(...)` applies the mode that the run request sets: `simulated` answers from `fake`,
`recorded` from the fixture with the same arguments, `live` from `execute`. The response lists
each call with its mode.
"""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import contextvars
import copy
import dataclasses
import datetime
import decimal
import enum
import http.client
import inspect
import json
import os
import re
import signal
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Awaitable, Mapping, Sequence
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, TypeVar, cast

__all__ = [
    "ContractError",
    "RunArgs",
    "RunInfo",
    "ServeHandle",
    "ToolCallError",
    "ToolFake",
    "current_run",
    "declare_run_tools",
    "record_usage",
    "serve",
    "simulate",
    "start_server",
    "tool",
    "use_run_fakes",
    "validate_run_request",
]

#: The run function of the agent: sync or async. It returns the output, any JSON.
RunFn = Callable[["RunArgs"], Any]
F = TypeVar("F", bound=Callable[..., Any])

#: The three tool modes.
TOOL_MODES = ("simulated", "recorded", "live")
#: The pattern of an error code.
ERROR_CODE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
#: The text that replaces the value of a secret in a response.
REDACTED = "[redacted]"

DEFAULT_PORT = 8080
DEFAULT_MAX_BODY = 10 * 1024 * 1024

_REQUIRED = ("v", "runId", "input", "params", "tools", "fixtures")
_PARAM_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_TOOL_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
_TRACEPARENT = re.compile(r"^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$")
# Shorter values are ordinary words and numbers: replacing them would destroy the output.
_MIN_SECRET_LENGTH = 4
# A line of a secret with many lines. A shorter line can be an ordinary word or a bracket.
_MIN_LINE_LENGTH = 8


@dataclass(frozen=True)
class RunArgs:
    """What `serve` gives to the run function of the agent."""

    #: Any JSON. Conversation history belongs here.
    input: Any
    #: The values of the parameters that `ratel.yaml` declares.
    params: dict[str, str | int | float | bool]
    #: The mode of each tool for this run, e.g. `{"refund_order": {"mode": "simulated"}}`.
    tools: dict[str, dict[str, Any]]
    #: The id of the run.
    run_id: str
    #: The W3C trace context of the run, when Ratel sends one.
    traceparent: str | None = None


@dataclass(frozen=True)
class RunInfo:
    """What the code of a run can read about it: see `current_run`."""

    #: The id of the run.
    run_id: str
    #: The W3C trace context of the run, when Ratel sends one.
    traceparent: str | None = None


@dataclass(frozen=True)
class ContractError:
    """A violation of the contract, at a JSON pointer."""

    #: The JSON pointer of the wrong field. `""` is the whole document.
    path: str
    #: What is wrong.
    message: str


class ToolCallError(Exception):
    """A failed tool call.

    `code` is `no_fake`, `no_fixture`, `no_run_scope` or `tool_failed`, and for a fake of
    `simulate()` also `simulator_budget`, `no_simulator` or `simulator_failed`.
    """

    def __init__(self, code: str, message: str) -> None:
        """A failed call with its code."""
        super().__init__(message)
        self.code = code


class ServeHandle:
    """A running server of `start_server`."""

    def __init__(self, server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        """Wrap a server that runs on `thread`."""
        self._server = server
        self._thread = thread

    @property
    def port(self) -> int:
        """The port that the server listens on."""
        return int(self._server.server_address[1])

    def close(self) -> None:
        """Stop the server and close its socket."""
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()


@dataclass(frozen=True)
class ToolFake:
    """The fake of one tool, for the fakes of a run: see `fake` of `ratel_ai.tools`.

    `tool` is the tool object, or the name of a tool that the code does not hold (an MCP
    server's, a context function's). `fake` is a function called with the tool's arguments, or a
    fixed answer.
    """

    tool: Any
    fake: Any


class _FakeTable:
    """The fakes of a run, by tool object and by name."""

    def __init__(self, entries: Sequence[ToolFake] = ()) -> None:
        self._by_name: dict[str, Any] = {}
        self._by_tool: dict[int, tuple[Any, Any]] = {}
        for entry in entries:
            if not isinstance(entry, ToolFake):
                raise TypeError("ratel: each fake must come from fake()")
            if isinstance(entry.tool, str):
                self._by_name[entry.tool] = entry.fake
            else:
                # Keyed by identity: tools need not be hashable. The tool is kept alive with it.
                self._by_tool[id(entry.tool)] = (entry.tool, entry.fake)

    def find(self, name: str, tool: Any = None) -> tuple[Any] | None:
        """The fake of a tool, as a 1-tuple: by its object first, then by its name."""
        if tool is not None:
            kept = self._by_tool.get(id(tool))
            if kept is not None and kept[0] is tool:
                return (kept[1],)
        if name in self._by_name:
            return (self._by_name[name],)
        return None


@dataclass
class _RunScope:
    info: RunInfo
    tools: Mapping[str, Any]
    next_fixture: Callable[[str, Any], dict[str, Any] | None]
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    usage: dict[str, float] | None = None
    #: The tools declared in this run, by name: the run response lists them.
    declared: dict[str, dict[str, Any]] = field(default_factory=dict)
    #: The fakes of the run: the eval entry gives them (see `use_run_fakes`).
    fakes: _FakeTable = field(default_factory=_FakeTable)


_scope: contextvars.ContextVar[_RunScope | None] = contextvars.ContextVar(
    "ratel_run_scope", default=None
)

# The servers of `serve` that are open in this process. While one is open, a tool call with no
# run scope fails: it must never run the real function in place of a simulated one.
_open_servers = 0
_open_servers_lock = threading.Lock()


def serve(
    run: RunFn,
    *,
    port: int | None = None,
    host: str = "0.0.0.0",
    secrets: Sequence[str] | None = None,
    max_body_bytes: int = DEFAULT_MAX_BODY,
) -> None:
    """Answer the run contract (sandbox/v1, HTTP mode) until the process stops.

    One line in the entry point of the image: `serve(run)`. It answers `GET /ratel/health` and
    `POST /ratel/run`. `run` gets one `RunArgs` and can be sync or async. SIGTERM stops it.

    Args:
        run: The run function of the agent. It returns the output: any JSON.
        port: Default: `$PORT`, else 8080. 0 picks a free port.
        host: Default: `0.0.0.0`.
        secrets: The names of the environment variables whose values never leave the container
            in a response. Default: the names in `$RATEL_SECRET_NAMES` (comma-separated).
        max_body_bytes: The largest request body, in bytes. Default: 10 MiB.
    """
    server = _make_server(run, port, host, secrets, max_body_bytes)
    if threading.current_thread() is threading.main_thread():

        def stop(signum: int, frame: Any) -> None:
            threading.Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, stop)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def start_server(
    run: RunFn,
    *,
    port: int | None = None,
    host: str = "0.0.0.0",
    secrets: Sequence[str] | None = None,
    max_body_bytes: int = DEFAULT_MAX_BODY,
) -> ServeHandle:
    """Start the server of `serve` on a background thread and return at once.

    For tests and for a process that does other work. The arguments are those of `serve`.
    """
    server = _make_server(run, port, host, secrets, max_body_bytes)
    thread = threading.Thread(
        target=server.serve_forever, args=(0.05,), name="ratel-serve", daemon=True
    )
    thread.start()
    return ServeHandle(server, thread)


def tool(name: str, execute: F, fake: Callable[..., Any] | None = None) -> F:
    """Wrap a tool so each run applies its mode.

    Inside a run of `serve`, the request sets the mode (default `simulated`):

    - `simulated` answers from `fake`, else from the run's fake of the same name (see
      `use_run_fakes`). With neither, the call fails with the code `no_fake`.
    - `recorded` answers from the fixture with the same tool name and normalized arguments. With
      no fixture, the call fails with the code `no_fixture`.
    - `live` runs `execute`.

    The response lists each call with its mode. Call the tool with keyword arguments or with one
    mapping. When `execute` is async, the tool is async and `fake` must be async too.

    In a process with no server of `serve`, the tool runs `execute`. While a server is open, a
    call with no run scope fails with the code `no_run_scope` and never runs `execute`. A worker
    thread does not get the scope of the run: carry it with `contextvars.copy_context().run`.

    Args:
        name: The name of the tool, as `ratel.yaml` and the run request name it.
        execute: The real function. It runs in mode `live`, and in a process with no server.
        fake: The fake handler. It answers in mode `simulated` and never has side effects.
    """
    if not callable(execute):
        raise TypeError(f"ratel: the tool {name} needs an execute function")
    is_async = inspect.iscoroutinefunction(execute)
    simulated = isinstance(fake, _Simulated)
    if fake is not None and not simulated and inspect.iscoroutinefunction(fake) != is_async:
        kind = "async" if is_async else "sync"
        raise TypeError(f"ratel: the fake handler of the tool {name} must be {kind}, as execute")

    if is_async:

        async def call_async(*args: Any, **kwargs: Any) -> Any:
            scope = _scope.get()
            if scope is None:
                _refuse_without_scope(name)
                return await execute(*args, **kwargs)
            call = _ToolCall(name, scope, _call_args(name, args, kwargs))
            try:
                result = await _answer_async(call, execute, fake, args, kwargs)
            except BaseException as error:
                call.failed(error)
                raise
            return call.answered(result)

        return cast(F, _named(call_async, execute, name))

    def call_sync(*args: Any, **kwargs: Any) -> Any:
        scope = _scope.get()
        if scope is None:
            _refuse_without_scope(name)
            return execute(*args, **kwargs)
        call = _ToolCall(name, scope, _call_args(name, args, kwargs))
        try:
            result = _answer_sync(call, execute, fake, args, kwargs)
        except BaseException as error:
            call.failed(error)
            raise
        return call.answered(result)

    return cast(F, _named(call_sync, execute, name))


def simulate(description: str | None = None, schema: Any = None) -> Callable[..., Any]:
    """A fake handler for `tool` that asks Ratel for the simulated answer.

    `tool("lookup_order", lookup, fake=simulate(description="Finds an order."))`. It fits a sync
    and an async tool. In mode `simulated`, the call goes to
    `POST $RATEL_BASE_URL/sandbox-runs/<run_id>/simulate` with the run token (`$RATEL_API_KEY`),
    which Ratel sets in the container of each run. Ratel answers with a recorded result of the
    same arguments, else with its model. A request has 30 seconds and one retry after a network
    error, a timeout or a 5xx, so one call can take a little over 60 seconds. A 501 (no simulator
    model) and a 502 (the model call failed, and was charged) are not retried. A redirect is never
    followed. Errors (a `ToolCallError`): `simulator_budget` when today's budget
    of the organization is used (429), `no_simulator` outside a run or without the two variables,
    `simulator_failed` for any other failure.

    Args:
        description: What the tool does, for the simulator model. Ratel's own description wins.
        schema: The JSON schema of the tool's input. Ratel's own schema wins.
    """
    return _Simulated(description, schema)


def use_run_fakes(fakes: Sequence[ToolFake]) -> None:
    """Give the current run its fakes.

    A tool with no fake of its own answers from them in mode `simulated`, by its object or by
    its name. Each adapter's `serve` calls it with its `fakes`. Outside a run it does nothing.
    """
    scope = _scope.get()
    if scope is not None:
        scope.fakes = _FakeTable(fakes)


def declare_run_tools(definitions: Sequence[Mapping[str, Any]]) -> None:
    """Declare tools in the current run: the run response lists them in `declaredTools`.

    A later definition of the same name wins. Outside a run it does nothing.
    """
    scope = _scope.get()
    if scope is None:
        return
    for definition in definitions:
        scope.declared[definition["name"]] = dict(definition)


def _run_fake(name: str, tool: Any = None) -> tuple[Any] | None:
    """The run's fake of a tool, by its object or by its name, as a 1-tuple."""
    scope = _scope.get()
    return scope.fakes.find(name, tool) if scope is not None else None


def _tool_setting(name: str) -> dict[str, Any] | None:
    """The setting of a tool in the current run, or None outside a run."""
    scope = _scope.get()
    if scope is None:
        return None
    setting = scope.tools.get(name)
    return setting if isinstance(setting, dict) else None


def current_run() -> RunInfo | None:
    """The run that the caller is inside, or `None` outside a run of `serve`."""
    scope = _scope.get()
    return scope.info if scope else None


def record_usage(
    *,
    input_tokens: float | None = None,
    output_tokens: float | None = None,
    cost_usd: float | None = None,
) -> None:
    """Add model usage to the current run. The response sums each call. Outside a run, nothing."""
    scope = _scope.get()
    if scope is None:
        return
    total = dict(scope.usage or {})
    for key, value in (
        ("inputTokens", input_tokens),
        ("outputTokens", output_tokens),
        ("costUsd", cost_usd),
    ):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value == value:
            total[key] = total.get(key, 0) + value
    scope.usage = total


def validate_run_request(doc: Any) -> list[ContractError]:
    """The violations of `run-request.schema.json` in a document.

    They come in the order of the reference verifier, so the first error has the same path.
    Empty: the document is a valid request.
    """
    if not isinstance(doc, dict):
        return [ContractError("", "must be object")]
    errors: list[ContractError] = []

    def fail(path: str, message: str) -> None:
        errors.append(ContractError(path, message))

    for name in _REQUIRED:
        if name not in doc:
            fail(f"/{name}", "is required")
    if "v" in doc and not (_is_number(doc["v"]) and doc["v"] == 1):
        fail("/v", "must be 1")
    if "runId" in doc and not (isinstance(doc["runId"], str) and doc["runId"]):
        fail("/runId", "must be a non-empty string")
    if "params" in doc:
        if not isinstance(doc["params"], dict):
            fail("/params", "must be object")
        else:
            for name, value in doc["params"].items():
                if not _PARAM_NAME.match(name):
                    fail(f"/params/{_esc(name)}", "is not a valid name")
                elif not isinstance(value, (str, int, float)):
                    fail(f"/params/{_esc(name)}", "must be string or number or boolean")
    if "tools" in doc:
        if not isinstance(doc["tools"], dict):
            fail("/tools", "must be object")
        else:
            for name, value in doc["tools"].items():
                path = f"/tools/{_esc(name)}"
                if not _TOOL_NAME.match(name):
                    fail(path, "is not a valid name")
                elif not isinstance(value, dict):
                    fail(path, "must be object")
                elif "mode" not in value:
                    fail(f"{path}/mode", "is required")
                elif value["mode"] not in TOOL_MODES:
                    fail(f"{path}/mode", f"must be one of {', '.join(TOOL_MODES)}")
                elif "description" in value and not isinstance(value["description"], str):
                    fail(f"{path}/description", "must be string")
    if "fixtures" in doc:
        if not isinstance(doc["fixtures"], list):
            fail("/fixtures", "must be array")
        else:
            for i, fixture in enumerate(doc["fixtures"]):
                path = f"/fixtures/{i}"
                if not isinstance(fixture, dict):
                    fail(path, "must be object")
                    continue
                for name in ("tool", "args", "result"):
                    if name not in fixture:
                        fail(f"{path}/{name}", "is required")
                tool_name = fixture.get("tool")
                if "tool" in fixture and not (
                    isinstance(tool_name, str) and _TOOL_NAME.match(tool_name)
                ):
                    fail(f"{path}/tool", "is not a valid tool name")
                if "args" in fixture and not isinstance(fixture["args"], dict):
                    fail(f"{path}/args", "must be object")
    if "traceparent" in doc and not (
        isinstance(doc["traceparent"], str) and _TRACEPARENT.match(doc["traceparent"])
    ):
        fail("/traceparent", "must be a W3C traceparent")
    return errors


# --- the server --------------------------------------------------------------------------------


def _make_server(
    run: RunFn,
    port: int | None,
    host: str,
    secrets: Sequence[str] | None,
    max_body_bytes: int,
) -> ThreadingHTTPServer:
    redactor = _Redactor(_secret_values(secrets))

    class Handler(_RunHandler):
        pass

    Handler.run = staticmethod(run)
    Handler.redactor = redactor
    Handler.max_body = max_body_bytes
    server = _Server((host, _port_from_env() if port is None else port), Handler)
    server.daemon_threads = True
    return server


class _Server(ThreadingHTTPServer):
    """A server of `serve`. It counts as open from its start to `server_close`."""

    _counted = False

    def server_activate(self) -> None:
        super().server_activate()
        global _open_servers
        with _open_servers_lock:
            _open_servers += 1
            self._counted = True

    def server_close(self) -> None:
        global _open_servers
        with _open_servers_lock:
            if self._counted:
                _open_servers -= 1
                self._counted = False
        super().server_close()


class _RunHandler(BaseHTTPRequestHandler):
    run: RunFn
    redactor: _Redactor
    max_body: int
    protocol_version = "HTTP/1.1"

    def do_GET(self) -> None:  # noqa: D102
        self._handle()

    def do_HEAD(self) -> None:  # noqa: D102
        self._handle()

    def do_POST(self) -> None:  # noqa: D102
        self._handle()

    def do_PUT(self) -> None:  # noqa: D102
        self._handle()

    def do_PATCH(self) -> None:  # noqa: D102
        self._handle()

    def do_DELETE(self) -> None:  # noqa: D102
        self._handle()

    def log_message(self, format: str, *args: Any) -> None:
        """Log nothing: a request line can carry a secret."""

    def _handle(self) -> None:
        path = self.path.split("?")[0]
        if path == "/ratel/health":
            if self.command not in ("GET", "HEAD"):
                return self._refuse()
            return self._send(200, {"ok": True})
        if path != "/ratel/run":
            return self._send(404, _error("not_found", f"No route {path}."))
        if self.command != "POST":
            return self._refuse()

        length = int(self.headers.get("content-length") or 0)
        if length > self.max_body:
            self.close_connection = True
            return self._send(
                413, _error("invalid_request", f"The body is larger than {self.max_body} bytes.")
            )
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except ValueError:
            return self._send(400, _error("invalid_request", "The body is not JSON."))
        errors = validate_run_request(body)
        if errors:
            first = errors[0]
            return self._send(
                400, _error("invalid_request", f"{first.path or '/'} {first.message}")
            )

        traceparent = body.get("traceparent")
        args = RunArgs(
            input=body["input"],
            params=body["params"],
            tools=body["tools"],
            run_id=body["runId"],
            traceparent=traceparent,
        )
        scope = _RunScope(
            info=RunInfo(run_id=body["runId"], traceparent=traceparent),
            tools=body["tools"],
            next_fixture=_fixture_reader(body["fixtures"]),
        )
        try:
            output = contextvars.copy_context().run(_call_run, type(self).run, args, scope)
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            # A cancelled run (`asyncio.CancelledError` is a BaseException) still gets an answer.
            return self._send(500, _failure("run_failed", error))
        response: dict[str, Any] = {"output": output, "toolCalls": scope.tool_calls}
        if scope.declared:
            response["declaredTools"] = [scope.declared[name] for name in sorted(scope.declared)]
        if scope.usage:
            response["usage"] = scope.usage
        self._send(200, response)

    def _refuse(self) -> None:
        message = f"{self.command} is not allowed on {self.path}."
        self._send(405, _error("method_not_allowed", message))

    def _send(self, status: int, body: Any) -> None:
        try:
            text = _dumps(self.redactor.json(body))
        except (TypeError, ValueError) as error:
            status = 500
            text = _dumps(self.redactor.json(_failure("invalid_response", error)))
        data = text.encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)


def _call_run(run: RunFn, args: RunArgs, scope: _RunScope) -> Any:
    _scope.set(scope)
    result = run(args)
    if inspect.isawaitable(result):
        result = _on_the_loop(result)
    return result


async def _await(awaitable: Awaitable[Any]) -> Any:
    return await awaitable


# Every async run of the process runs on one event loop, on its own thread. A client that a run
# makes and keeps (AsyncOpenAI, an MCP session) is bound to the loop it was made on: a new loop
# per run would close it under the next run ("Event loop is closed").
_loop: asyncio.AbstractEventLoop | None = None
_loop_lock = threading.Lock()


def _shared_loop() -> asyncio.AbstractEventLoop:
    global _loop
    with _loop_lock:
        if _loop is None or _loop.is_closed():
            loop = asyncio.new_event_loop()
            threading.Thread(target=loop.run_forever, name="ratel-serve-loop", daemon=True).start()
            _loop = loop
        return _loop


def _on_the_loop(awaitable: Awaitable[Any]) -> Any:
    """Run `awaitable` on the shared loop, in the caller's context (the run scope), and wait."""
    loop = _shared_loop()
    context = contextvars.copy_context()
    done: concurrent.futures.Future[Any] = concurrent.futures.Future()

    def start() -> None:
        # The task copies the current context: the caller's, with the run scope.
        task = context.run(loop.create_task, _await(awaitable))

        def finish(task: asyncio.Task[Any]) -> None:
            if task.cancelled():
                done.set_exception(asyncio.CancelledError())
            elif task.exception() is not None:
                done.set_exception(cast("BaseException", task.exception()))
            else:
                done.set_result(task.result())

        task.add_done_callback(finish)

    loop.call_soon_threadsafe(start)
    return done.result()


def _error(code: str, message: str) -> dict[str, Any]:
    return {"error": {"code": code, "message": message}}


def _failure(fallback: str, error: BaseException) -> dict[str, Any]:
    code = getattr(error, "code", None)
    if not (isinstance(code, str) and ERROR_CODE.match(code)):
        code = fallback
    return _error(code, str(error) or "The run failed.")


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def _port_from_env() -> int:
    raw = os.environ.get("PORT", "")
    if raw == "":
        return DEFAULT_PORT
    if not raw.isdigit() or int(raw) > 65535:
        raise ValueError(f"ratel: PORT must be a port number, got {raw!r}")
    return int(raw)


def _secret_values(names: Sequence[str] | None) -> list[str]:
    if names is None:
        raw = os.environ.get("RATEL_SECRET_NAMES", "")
        names = [name.strip() for name in raw.split(",") if name.strip()]
    return [value for value in (os.environ.get(name) for name in names) if value]


# --- the tool calls ----------------------------------------------------------------------------


class _ToolCall:
    """One call of a tool inside a run: its mode, and its record in the response."""

    def __init__(self, name: str, scope: _RunScope, args: dict[str, Any]) -> None:
        self.name = name
        self.scope = scope
        setting = scope.tools.get(name)
        self.mode: str = setting["mode"] if isinstance(setting, dict) else "simulated"
        # A copy, so later changes to the arguments do not change the record.
        self.args = _to_json(args)

    def answered(self, result: Any) -> Any:
        self._record({"result": _to_json(result)})
        return result

    def failed(self, error: BaseException) -> None:
        code = error.code if isinstance(error, ToolCallError) else "tool_failed"
        self._record({"error": {"code": code, "message": str(error)}})

    def fixture_result(self) -> Any:
        fixture = self.scope.next_fixture(self.name, self.args)
        if fixture is None:
            raise ToolCallError(
                "no_fixture",
                f"The tool {self.name} is recorded and has no fixture for these arguments.",
            )
        return json.loads(_dumps(fixture["result"]))

    def no_fake(self) -> ToolCallError:
        return ToolCallError(
            "no_fake", f"The tool {self.name} is simulated and has no fake handler."
        )

    def _record(self, outcome: dict[str, Any]) -> None:
        self.scope.tool_calls.append(
            {"name": self.name, "args": self.args, "mode": self.mode, **outcome}
        )


_SIMULATE_TIMEOUT_S = 30
# 501: no simulator model, a retry cannot succeed. 502: the model call failed and was charged.
_SIMULATE_NO_RETRY = frozenset({501, 502})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an answer, not a new request: the run token goes to RATEL_BASE_URL only."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


_simulator_opener = urllib.request.build_opener(_NoRedirect)


class _Simulated:
    """The fake handler of `simulate`. `tool` calls `ask` with the call in place of the fake."""

    def __init__(self, description: str | None, schema: Any) -> None:
        self.description = description
        self.schema = schema

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        raise TypeError("ratel: simulate() is a fake handler: pass it as fake= of tool()")

    def ask(self, call: _ToolCall) -> Any:
        base = os.environ.get("RATEL_BASE_URL", "").strip()
        token = os.environ.get("RATEL_API_KEY", "").strip()
        run_id = call.scope.info.run_id
        if not base or not token or not run_id:
            raise ToolCallError(
                "no_simulator",
                f"The tool {call.name} asks Ratel's simulator, which answers only inside a "
                "Ratel run (RATEL_BASE_URL and RATEL_API_KEY set).",
            )
        url = f"{base.rstrip('/')}/sandbox-runs/{urllib.parse.quote(run_id, safe='')}/simulate"
        body: dict[str, Any] = {"tool": call.name, "args": call.args}
        if self.schema is not None:
            body["schema"] = self.schema
        if self.description is not None:
            body["description"] = self.description
        status, answer = _post_with_retry(url, token, _dumps(body).encode(), call.name)
        if 200 <= status < 300 and isinstance(answer, dict) and "result" in answer:
            return answer["result"]
        message = answer.get("message") if isinstance(answer, dict) else None
        reason = message if isinstance(message, str) else f"Ratel's simulator answered {status}."
        code = "simulator_budget" if status == 429 else "simulator_failed"
        raise ToolCallError(code, f"The tool {call.name} was not simulated: {reason}")


def _post_with_retry(url: str, token: str, body: bytes, name: str) -> tuple[int, Any]:
    """POST `body`; one retry after a network error, a timeout or a 5xx other than 501 and 502."""
    failure: BaseException | None = None
    for attempt in range(2):
        request = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
        )
        # The limit covers the whole request: the socket timeout alone limits each read.
        deadline = time.monotonic() + _SIMULATE_TIMEOUT_S
        try:
            with _simulator_opener.open(request, timeout=_SIMULATE_TIMEOUT_S) as response:
                return response.status, _read_json(_read_before(response, deadline))
        except urllib.error.HTTPError as error:
            if error.code < 500 or error.code in _SIMULATE_NO_RETRY or attempt == 1:
                try:
                    raw = _read_before(error, deadline)
                except OSError:
                    raw = b""
                return error.code, _read_json(raw)
            failure = error
        except (urllib.error.URLError, OSError, http.client.HTTPException) as error:
            failure = error
    raise ToolCallError("simulator_failed", f"The tool {name} was not simulated: {failure}")


def _read_before(stream: Any, deadline: float) -> bytes:
    """Read the whole body of `stream`, or raise `TimeoutError` when `deadline` comes first."""
    sock = _socket_of(stream)
    chunks: list[bytes] = []
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Ratel's simulator did not answer in time.")
        # http.client closes the socket once the whole body is in: fileno() is then -1.
        if sock is not None and sock.fileno() != -1:
            sock.settimeout(remaining)
        chunk = stream.read1(65536)
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)


def _socket_of(stream: Any) -> socket.socket | None:
    """The socket under an HTTP response (HTTPError -> HTTPResponse -> reader -> SocketIO)."""
    for _ in range(5):
        if isinstance(stream, socket.socket):
            return stream
        stream = (
            getattr(stream, "fp", None)
            or getattr(stream, "raw", None)
            or getattr(stream, "_sock", None)
        )
    return None


def _read_json(raw: bytes) -> Any:
    try:
        return json.loads(raw)
    except ValueError:
        return None


def _refuse_without_scope(name: str) -> None:
    """Fail a call with no run scope while a server is open. With no server, do nothing."""
    if _open_servers == 0:
        return
    raise ToolCallError(
        "no_run_scope",
        f"The tool {name} was called with no run scope while a server of serve is open. "
        "A worker thread does not get the scope of the run: "
        "call the tool through contextvars.copy_context().run.",
    )


def _answer_sync(
    call: _ToolCall,
    execute: Callable[..., Any],
    fake: Callable[..., Any] | None,
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
) -> Any:
    if call.mode == "live":
        return execute(*args, **kwargs)
    if call.mode == "recorded":
        return call.fixture_result()
    if fake is None:
        found = call.scope.fakes.find(call.name)
        if found is None:
            raise call.no_fake()
        fake = _as_handler(found[0])
    if isinstance(fake, _Simulated):
        return fake.ask(call)
    result = fake(*args, **kwargs)
    if inspect.isawaitable(result):
        raise TypeError(f"ratel: the fake of the tool {call.name} must be sync, as the tool")
    return result


async def _answer_async(
    call: _ToolCall,
    execute: Callable[..., Any],
    fake: Callable[..., Any] | None,
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
) -> Any:
    if call.mode == "live":
        return await execute(*args, **kwargs)
    if call.mode == "recorded":
        return call.fixture_result()
    if fake is None:
        found = call.scope.fakes.find(call.name)
        if found is None:
            raise call.no_fake()
        fake = _as_handler(found[0])
    if isinstance(fake, _Simulated):
        # The request blocks: it runs on a thread, with the scope of the run.
        return await asyncio.to_thread(contextvars.copy_context().run, fake.ask, call)
    result = fake(*args, **kwargs)
    return await result if inspect.isawaitable(result) else result


def _as_handler(fake: Any) -> Callable[..., Any]:
    """A fake of the run as a handler: a function or `simulate()` as it is, a value as a copy."""
    if isinstance(fake, _Simulated) or callable(fake):
        return cast("Callable[..., Any]", fake)
    return lambda *args, **kwargs: copy.deepcopy(fake)


def _call_args(name: str, args: tuple[Any, ...], kwargs: dict[str, Any]) -> dict[str, Any]:
    if not args:
        return dict(kwargs)
    if len(args) == 1 and not kwargs and isinstance(args[0], Mapping):
        return dict(args[0])
    raise TypeError(f"ratel: call the tool {name} with keyword arguments or with one mapping")


def _named(wrapper: Callable[..., Any], execute: Callable[..., Any], name: str) -> Any:
    wrapper.__name__ = getattr(execute, "__name__", name)
    wrapper.__qualname__ = getattr(execute, "__qualname__", name)
    wrapper.__doc__ = execute.__doc__
    wrapper.__wrapped__ = execute  # type: ignore[attr-defined]
    return wrapper


def _fixture_reader(
    fixtures: Sequence[dict[str, Any]],
) -> Callable[[str, Any], dict[str, Any] | None]:
    """The fixture for a call. Equal fixtures answer in order, and the last one repeats."""
    queues: dict[str, list[dict[str, Any]]] = {}
    for fixture in fixtures:
        queues.setdefault(f"{fixture['tool']}\n{_normalize(fixture['args'])}", []).append(fixture)
    lock = threading.Lock()

    def next_fixture(tool: str, args: Any) -> dict[str, Any] | None:
        with lock:
            queue = queues.get(f"{tool}\n{_normalize(args)}")
            if not queue:
                return None
            return queue.pop(0) if len(queue) > 1 else queue[0]

    return next_fixture


def _normalize(value: Any) -> str:
    """JSON with sorted object keys and one text for each number: equal arguments give equal text.

    JSON has one number type, so `10.0` and `10` are the same argument.
    """
    return json.dumps(
        _whole_floats_as_ints(_to_json(value)),
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _whole_floats_as_ints(value: Any) -> Any:
    """The JSON value with each float of a whole value as an int, at each depth. A bool stays."""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, list):
        return [_whole_floats_as_ints(item) for item in value]
    if isinstance(value, dict):
        return {key: _whole_floats_as_ints(item) for key, item in value.items()}
    return value


def _to_json(value: Any) -> Any:
    """The value as JSON carries it, with structured values as their JSON.

    A Pydantic model, a dataclass or a date becomes what the model's JSON holds
    (`{"placed": "2024-01-02"}`). What JSON still cannot carry becomes its text.
    """
    try:
        return json.loads(json.dumps(value, ensure_ascii=False, allow_nan=False, default=_jsonable))
    except (TypeError, ValueError):
        return str(value)


def _jsonable(value: Any) -> Any:
    """`json.dumps`'s `default`: one value JSON does not know, as a value it knows."""
    # A Pydantic model, by duck typing: this module imports only the standard library.
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump) and not isinstance(value, type):
        return model_dump(mode="json")
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return dataclasses.asdict(value)
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, enum.Enum):
        return value.value
    if isinstance(value, (set, frozenset, tuple)):
        return list(value)
    if isinstance(value, (uuid.UUID, decimal.Decimal)):
        return str(value)
    raise TypeError(f"{type(value).__name__} is not JSON")


# --- redaction ---------------------------------------------------------------------------------


class _Redactor:
    """Replace the values of the secrets in each string of a JSON value, object keys too."""

    def __init__(self, secrets: Sequence[str]) -> None:
        variants = {v for secret in secrets for v in _variants(secret)}
        self.values = sorted(
            (v for v in variants if len(v) >= _MIN_SECRET_LENGTH), key=len, reverse=True
        )

    def text(self, value: str) -> str:
        for secret in self.values:
            value = value.replace(secret, REDACTED)
        return value

    def json(self, value: Any) -> Any:
        if not self.values:
            return value
        if isinstance(value, str):
            return self.text(value)
        if _is_number(value) and json.dumps(value) in self.values:
            return REDACTED
        if isinstance(value, (list, tuple)):
            return [self.json(item) for item in value]
        if isinstance(value, dict):
            return {
                self.text(k) if isinstance(k, str) else k: self.json(v) for k, v in value.items()
            }
        return value


def _variants(secret: str) -> list[str]:
    """A secret as it is, trimmed, inside JSON text, in a URL, in base64, and each of its lines."""
    return [
        secret,
        secret.strip(),
        json.dumps(secret, ensure_ascii=False)[1:-1],
        urllib.parse.quote(secret, safe="-_.!~*'()"),
        base64.b64encode(secret.encode("utf-8")).decode("ascii"),
        *(line for line in re.split(r"\r?\n", secret) if len(line) >= _MIN_LINE_LENGTH),
    ]


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _esc(part: str) -> str:
    return part.replace("~", "~0").replace("/", "~1")
