"""The core of `serve(agent, fakes=...)`, `with_ratel(agent)` and `fake(tool, fn)`.

Each framework package builds its three exports on it (ADR 0018 of ratel-ai/ratel). For adapter
authors:

- `agent_run` / `serve_agent`: the run function of an agent: the run's fakes, the standard input
  as messages, the flush of telemetry;
- `ratel_tools`: wrap the tools where the agent's tools come together, with the run's modes and
  description overrides, in the agent's catalog;
- `send_agent_catalog`: the catalog of one agent, sent at the first run and again when it
  changes, never at import;
- `fake`: the fake of one tool for the eval entry, typed from a plain function.

```python
from ratel_ai.tools import fake

fakes = [fake(refund_order, lambda order_id: {"order_id": order_id, "status": "refunded"})]
```

Each wrapped tool:

1. applies the mode of the run (see `ratel_ai.serve.tool`): `simulated` answers from its fake,
   `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the tool runs as
   before;
2. inside a run whose request sets a description for the tool, takes that description;
3. is in the agent's catalog, and inside a run, in the run response's `declaredTools`.

Plain functions need no adapter: the name is the key of a mapping or the function's `__name__`,
the description its docstring, the input schema comes from its signature. Context functions that
the code calls on its own (not the model) use `ratel_ai.serve.tool`; their fakes are by name.
"""

from __future__ import annotations

import functools
import hashlib
import inspect
import json
import os
import typing
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import (
    TYPE_CHECKING,
    Any,
    Generic,
    Protocol,
    TypeVar,
    Union,
    cast,
    get_args,
    get_origin,
    overload,
)

from ratel_ai.serve import (
    RunArgs,
    RunFn,
    ToolCallError,
    ToolFake,
    _FakeTable,
    _run_fake,
    _scope,
    _Simulated,
    _tool_setting,
    declare_run_tools,
    serve,
    simulate,
    tool,
    use_run_fakes,
)

if TYPE_CHECKING:
    from typing_extensions import ParamSpec

    P = ParamSpec("P")

__all__ = [
    "AgentCall",
    "FunctionTools",
    "ToolFacts",
    "ToolFake",
    "ToolsAdapter",
    "agent_run",
    "fake",
    "flush_telemetry",
    "messages_of",
    "ratel_tools",
    "send_agent_catalog",
    "serve_agent",
]

T = TypeVar("T")
R = TypeVar("R")

#: The function that applies the modes: it takes the function the framework calls, and returns a
#: function with the same signature that applies the mode of each run.
Modes = Callable[[Callable[..., Any]], Callable[..., Any]]

# The attribute that names a wrapped tool: a tool wrapped twice keeps its one wrapper.
_HOOKED = "__ratel_hooked__"


@dataclass(frozen=True)
class ToolFacts:
    """What the hook reads of one tool."""

    #: The name of the tool: the name the model sees.
    name: str
    #: The description the model sees.
    description: str = ""
    #: The JSON schema of the input.
    input_schema: Any = None


class ToolsAdapter(Protocol[T]):
    """How one framework's tools map onto the hook: the second argument of `ratel_tools`.

    Each method returns a copy. `describe` is optional: without it, a run that sets a description
    fails with `override_unsupported`.
    """

    def read(self, tool: T, key: str | None) -> ToolFacts | None:
        """The facts of a tool, or None to leave it as it is, undeclared. `key`: its mapping key."""
        ...

    def wrap(self, tool: T, modes: Modes) -> T:
        """A copy of the tool whose function (the one the framework calls) is `modes(function)`."""
        ...

    def describe(self, tool: T, description: str) -> T:
        """A copy of the tool with another description, the one the model sees."""
        ...


class FunctionTools(Generic[T]):
    """The mapping of plain functions: the default adapter."""

    def read(self, tool: Any, key: str | None) -> ToolFacts | None:
        """Name: the key, else `__name__`. Description: the docstring. Schema: the signature.

        A `functools.partial` takes the name and docstring of the function it wraps. A callable
        with no name (an instance with `__call__`) raises `TypeError`: passed through, it would
        run live in every mode. Give it a name with a mapping key.
        """
        if not callable(tool):
            return None
        inner = tool
        while isinstance(inner, functools.partial):
            inner = inner.func
        name = key or getattr(inner, "__name__", None)
        if not name:
            raise TypeError(
                f"ratel: the tool {tool!r} has no name; pass the tools as a mapping, "
                "{name: tool}, so each one has the name the model sees"
            )
        return ToolFacts(
            name=name,
            description=inspect.getdoc(inner) or "",
            input_schema=_schema_of(tool),
        )

    def wrap(self, tool: Any, modes: Modes) -> Any:
        """The function with the modes."""
        return modes(tool)

    def describe(self, tool: Any, description: str) -> Any:
        """A copy of the function with another docstring."""
        if inspect.iscoroutinefunction(tool):

            async def described_async(*args: Any, **kwargs: Any) -> Any:
                return await tool(*args, **kwargs)

            described: Callable[..., Any] = described_async
        else:

            def described_sync(*args: Any, **kwargs: Any) -> Any:
                return tool(*args, **kwargs)

            described = described_sync
        functools.update_wrapper(described, tool)
        described.__doc__ = description
        return described


_FUNCTIONS: FunctionTools[Any] = FunctionTools()


# --- fake(tool, fn) -----------------------------------------------------------------------------


@overload
def fake(
    tool: Callable[P, Awaitable[R]], fn: Callable[P, Awaitable[R]] | Callable[P, R] | R
) -> ToolFake: ...


@overload
def fake(tool: Callable[P, R], fn: Callable[P, R] | R) -> ToolFake: ...


@overload
def fake(tool: str, fn: Any) -> ToolFake: ...


def fake(tool: Any, fn: Any) -> ToolFake:
    """The fake of one tool, for the eval entry: `serve(agent, fakes=[fake(refund_order, fn)])`.

    `tool` is the tool's function, or the name of a tool that the code does not hold (an MCP
    server's, a context function's). With a function, mypy checks `fn` against it: a function of
    the same arguments that returns the same result (an awaitable of it for an async tool), or a
    fixed result. A framework package whose tools are objects makes its own typed `fake` over
    `ToolFake(tool, fn)`.
    """
    if tool is None or not (isinstance(tool, str) or callable(tool)):
        raise TypeError("ratel: fake() takes a tool's function or a tool's name")
    return ToolFake(tool=tool, fake=fn)


# --- ratel_tools --------------------------------------------------------------------------------


def ratel_tools(
    tools: Mapping[str, T] | Sequence[T],
    adapter: ToolsAdapter[T] | None = None,
    *,
    agent: str | None = None,
    fakes: Sequence[ToolFake] = (),
    send_now: bool = False,
) -> Any:
    """Wrap the tools where an agent's tools come together, for adapter authors.

    Returns the tools in the shape it got: a mapping stays a mapping (a dict), a sequence a list.
    A tool the adapter does not read comes back as it is.

    Args:
        tools: The tools, as a mapping by name or a sequence.
        adapter: How to read and wrap the tools of a framework. Default: plain functions.
        agent: The agent whose tools these are. Its catalog goes out at the first call of one of
            its tools, or at once inside a run, and again when it changes; never while wrapping
            outside a run.
        fakes: Fakes for mode `simulated`, from `fake`. They win over the run's fakes. Without
            either, a simulated call asks Ratel's simulator in Ratel's run container
            (``RATEL_SECRET_NAMES`` defined and ``RATEL_BASE_URL`` set), and fails with
            `no_fake` elsewhere.
        send_now: Send the catalog now, also outside a run (once per change). An adapter sets it
            where it wraps on the agent's call path (each run or step), so an agent whose tools
            are never called still has a catalog. Never at import.
    """
    hook_adapter = cast("ToolsAdapter[Any]", adapter or _FUNCTIONS)
    given = _FakeTable(fakes)
    definitions: list[dict[str, Any]] = []
    out = [False]

    # Outside a run, until the catalog is out; inside each run, again, so each run response
    # lists the tools. The catalog's hash keeps the events to one per change.
    def send_catalog() -> None:
        in_run = _scope.get() is not None
        if out[0] and not in_run:
            return
        if agent is None:
            declare_run_tools(definitions)
            out[0] = True
        else:
            out[0] = _send_catalog(agent, definitions) != "waiting" or out[0]

    def hook(original: Any, key: str | None) -> Any:
        facts = hook_adapter.read(original, key)
        if facts is None:
            return original
        definitions.append(_definition(facts))
        return _hook_one(original, facts, hook_adapter, given, send_catalog)

    if isinstance(tools, Mapping):
        result: Any = {key: hook(value, key) for key, value in tools.items()}
    else:
        result = [hook(value, None) for value in tools]
    if send_now or _scope.get() is not None:
        send_catalog()
    return result


def _hook_one(
    original: Any,
    facts: ToolFacts,
    adapter: ToolsAdapter[Any],
    given: _FakeTable,
    send_catalog: Callable[[], None],
) -> Any:
    hooked = original
    # A tool wrapped before (a mapping wrapped twice) keeps its one wrapper: a second one would
    # record each call twice.
    if getattr(original, _HOOKED, None) != facts.name:

        def find() -> tuple[Any] | None:
            return given.find(facts.name, original) or _run_fake(facts.name, original)

        def modes(function: Callable[..., Any]) -> Callable[..., Any]:
            return _with_modes(facts, function, find, send_catalog)

        hooked = adapter.wrap(original, modes)
    setting = _tool_setting(facts.name)
    description = setting.get("description") if setting else None
    if isinstance(description, str) and description != facts.description:
        describe = getattr(adapter, "describe", None)
        if not callable(describe):
            raise ToolCallError(
                "override_unsupported",
                f"The run sets a description for the tool {facts.name}, "
                "and this framework cannot change it.",
            )
        hooked = describe(hooked, description)
    if getattr(hooked, _HOOKED, None) != facts.name:
        try:
            setattr(hooked, _HOOKED, facts.name)
        except (AttributeError, TypeError):  # A tool object that takes no new attribute.
            pass
    return hooked


def _in_ratel_run_container() -> bool:
    """True in Ratel's run container.

    Ratel sets ``RATEL_SECRET_NAMES`` (empty when there are no secrets) and ``RATEL_BASE_URL`` in
    the container of each run and smoke check. A local process with only ``RATEL_BASE_URL`` and
    ``RATEL_API_KEY`` set is not one, nor is ``ratel run --local``, which never sets
    ``RATEL_BASE_URL``.
    """
    base_url = os.environ.get("RATEL_BASE_URL", "").strip()
    return "RATEL_SECRET_NAMES" in os.environ and bool(base_url)


def _with_modes(
    facts: ToolFacts,
    function: Callable[..., Any],
    find: Callable[[], tuple[Any] | None],
    send_catalog: Callable[[], None],
) -> Callable[..., Any]:
    """The function, applying the modes of each run with the fake found at each call."""

    def handler() -> Callable[..., Any] | None:
        found = find()
        if found is not None:
            return _fake(facts.name, function, found[0])
        if _in_ratel_run_container():
            return simulate(description=facts.description, schema=facts.input_schema)
        return None

    if inspect.iscoroutinefunction(function):

        async def call_async(*args: Any, **kwargs: Any) -> Any:
            send_catalog()
            return await tool(facts.name, function, fake=handler())(*args, **kwargs)

        return functools.update_wrapper(call_async, function)

    def call_sync(*args: Any, **kwargs: Any) -> Any:
        send_catalog()
        return tool(facts.name, function, fake=handler())(*args, **kwargs)

    return functools.update_wrapper(call_sync, function)


def _fake(name: str, function: Callable[..., Any], fake: Any) -> Callable[..., Any]:
    if isinstance(fake, _Simulated):
        return cast("Callable[..., Any]", fake)
    is_async = inspect.iscoroutinefunction(function)
    if callable(fake):
        if inspect.iscoroutinefunction(fake) == is_async:
            return cast("Callable[..., Any]", fake)
        if is_async:

            async def fake_async(*args: Any, **kwargs: Any) -> Any:
                return fake(*args, **kwargs)

            return fake_async
        raise TypeError(f"ratel: the fake of the tool {name} must be sync, as the tool")
    if is_async:

        async def fixed_async(*args: Any, **kwargs: Any) -> Any:
            return fake

        return fixed_async
    return lambda *args, **kwargs: fake


# --- the catalog of an agent --------------------------------------------------------------------

# The hash of the catalog that went out last, per agent: once per process and content.
_sent_hashes: dict[str, str] = {}


def send_agent_catalog(agent: str, tools: Sequence[ToolFacts | Mapping[str, Any]]) -> bool:
    """Send the catalog of one agent: every tool it has, with name, description and schema.

    Each adapter's `serve` calls it at each run, and its `with_ratel` at the agent's first call;
    never at import. Inside a run, the tools go in the run response's `declaredTools`. The
    definitions go out as `ratel.catalog.definition` log events, each with `gen_ai.agent.name`,
    the first time and again when the catalog's hash changes; while telemetry is not set up, they
    wait. Two agents in one process are two catalogs. Returns whether the events went out.
    """
    return _send_catalog(agent, tools) == "sent"


def _send_catalog(agent: str, tools: Sequence[ToolFacts | Mapping[str, Any]]) -> str:
    if not isinstance(agent, str) or not agent:
        raise TypeError("ratel: an agent catalog needs the agent's name")
    definitions = sorted(
        (_definition(item) for item in tools), key=lambda definition: definition["name"]
    )
    declare_run_tools(definitions)
    digest = hashlib.sha256(
        json.dumps(
            {"agent": agent, "definitions": definitions}, sort_keys=True, default=str
        ).encode()
    ).hexdigest()
    if _sent_hashes.get(agent) == digest:
        return "unchanged"
    try:
        from ratel_ai import telemetry
    except ImportError:  # A slim image with `ratel_ai.serve` and this module alone.
        return "waiting"
    if not telemetry.record_agent_catalog_definitions(
        agent, [_Definition(definition) for definition in definitions]
    ):
        return "waiting"
    _sent_hashes[agent] = digest
    return "sent"


def _definition(item: ToolFacts | Mapping[str, Any]) -> dict[str, Any]:
    if isinstance(item, ToolFacts):
        name, description, schema = item.name, item.description, item.input_schema
    else:
        name = item["name"]
        description = item.get("description") or ""
        schema = item.get("inputSchema", item.get("input_schema"))
    definition: dict[str, Any] = {"name": name, "description": description or ""}
    if schema is not None:
        definition["inputSchema"] = schema
    return definition


class _Definition:
    """A declared tool, in the shape the catalog definition events read."""

    def __init__(self, definition: Mapping[str, Any]) -> None:
        self.id = definition["name"]
        self.name = definition["name"]
        self.description = definition["description"]
        self.tags: list[str] = []
        self.input_schema = definition.get("inputSchema")
        self.output_schema = None


# --- the run function of an agent ---------------------------------------------------------------


@dataclass
class AgentCall:
    """What an adapter's `serve` gets for each run: see `agent_run`."""

    #: The run's input as messages (`{"role", "content"}`): `{messages}`, `{message}` or a string.
    messages: list[dict[str, Any]]
    #: The run's input as it came.
    input: Any
    #: The values of the parameters that `ratel.yaml` declares.
    params: Mapping[str, Any]
    #: The id of the run.
    run_id: str
    #: The W3C trace context of the run, when Ratel sends one: the framework's call carries it.
    traceparent: str | None = None


def agent_run(run: Callable[[AgentCall], Any], *, fakes: Sequence[ToolFake] = ()) -> RunFn:
    """The run function of `ratel_ai.serve.serve` for an agent, for adapter authors.

    For each run it gives the run its fakes, turns the standard input into messages, calls `run`
    (sync or async) with them, and flushes telemetry. The output is what `run` returns; tool calls
    go in the run response through the wrapped tools, and usage through `record_usage`. When the
    run request carries a `traceparent` and OpenTelemetry is installed, `run` runs in that trace:
    its spans continue the run's trace.
    """
    entries = list(fakes)

    def run_function(args: RunArgs) -> Any:
        use_run_fakes(entries)
        call = AgentCall(
            messages=messages_of(args.input),
            input=args.input,
            params=args.params,
            run_id=args.run_id,
            traceparent=args.traceparent,
        )
        token = _attach_trace(args.traceparent)
        try:
            result = run(call)
        except BaseException:
            flush_telemetry()
            raise
        finally:
            _detach_trace(token)
        if inspect.isawaitable(result):
            return _flushed(result, args.traceparent)
        flush_telemetry()
        return result

    return run_function


async def _flushed(result: Awaitable[Any], traceparent: str | None) -> Any:
    # The run's coroutine runs here, in the task of the serve loop: the trace is attached again.
    token = _attach_trace(traceparent)
    try:
        return await result
    finally:
        _detach_trace(token)
        flush_telemetry()


def _attach_trace(traceparent: str | None) -> Any:
    """Make the run's W3C trace context the current one, when OpenTelemetry is installed."""
    if not traceparent:
        return None
    try:
        from opentelemetry import context, propagate
    except ImportError:
        return None
    return context.attach(propagate.extract({"traceparent": traceparent}))


def _detach_trace(token: Any) -> None:
    if token is not None:
        from opentelemetry import context

        context.detach(token)


def serve_agent(
    run: Callable[[AgentCall], Any], *, fakes: Sequence[ToolFake] = (), **options: Any
) -> None:
    """Serve an agent on the run contract: `ratel_ai.serve.serve` over `agent_run`."""
    serve(agent_run(run, fakes=fakes), **options)


_ROLES = frozenset({"system", "user", "assistant", "tool"})


def messages_of(input: Any) -> list[dict[str, Any]]:
    """The standard input of an agent as messages.

    `{"messages": [{"role", "content"}]}`, `{"message": ...}` (one user message) or a string (one
    user message). Anything else fails with the code `invalid_input`.
    """
    if isinstance(input, str):
        return [{"role": "user", "content": input}]
    if isinstance(input, Mapping):
        messages = input.get("messages")
        if isinstance(messages, list):
            result = []
            for index, item in enumerate(messages):
                role = item.get("role") if isinstance(item, Mapping) else None
                if role not in _ROLES or "content" not in item:
                    raise ToolCallError(
                        "invalid_input",
                        f"The input's messages[{index}] needs a role "
                        "(system, user, assistant, tool) and content.",
                    )
                result.append({"role": role, "content": item["content"]})
            return result
        if "message" in input:
            return [{"role": "user", "content": input["message"]}]
    raise ToolCallError(
        "invalid_input", "The input must be {messages: [{role, content}]}, {message} or a string."
    )


def flush_telemetry() -> None:
    """Flush the global OpenTelemetry providers, when they can: a run's spans and events go out."""
    try:
        from opentelemetry import _logs, trace
    except ImportError:
        return
    for provider in (_logs.get_logger_provider(), trace.get_tracer_provider()):
        flush = getattr(provider, "force_flush", None)
        if callable(flush):
            try:
                flush()
            except Exception:  # Telemetry never fails a run.
                pass


_JSON_TYPES: dict[Any, str] = {
    str: "string",
    int: "integer",
    float: "number",
    bool: "boolean",
    dict: "object",
    list: "array",
}


def _schema_of(function: Callable[..., Any]) -> dict[str, Any]:
    """A JSON schema of the keyword arguments of a function, from its type hints."""
    try:
        signature = inspect.signature(function)
    except (TypeError, ValueError):
        return {"type": "object"}
    hints = _hints_of(function)
    properties: dict[str, Any] = {}
    required: list[str] = []
    for name, parameter in signature.parameters.items():
        if parameter.kind in (parameter.VAR_POSITIONAL, parameter.VAR_KEYWORD):
            continue
        properties[name] = _type_schema(hints.get(name, parameter.annotation))
        if parameter.default is parameter.empty:
            required.append(name)
    schema: dict[str, Any] = {"type": "object", "properties": properties}
    if required:
        schema["required"] = required
    return schema


def _hints_of(function: Callable[..., Any]) -> dict[str, Any]:
    """The type hints of a function, resolved.

    On Python 3.9, a PEP 604 hint (`str | None`) written as a string cannot be evaluated: it is
    read from its text instead.
    """
    try:
        return typing.get_type_hints(function)
    except Exception:
        raw = getattr(function, "__annotations__", {}) or {}
        return {
            name: _from_text(hint) if isinstance(hint, str) else hint for name, hint in raw.items()
        }


_TEXT_TYPES: dict[str, Any] = {
    "str": str,
    "int": int,
    "float": float,
    "bool": bool,
    "dict": dict,
    "list": list,
}


def _from_text(hint: str) -> Any:
    """A type from the text of a simple hint: `str`, `str | None`, `Optional[int]`, `list[str]`."""
    text = hint.strip()
    for prefix in ("Optional[", "typing.Optional["):
        if text.startswith(prefix) and text.endswith("]"):
            return _from_text(text[len(prefix) : -1])
    options = [part.strip() for part in text.split("|") if part.strip() not in ("None", "")]
    if len(options) == 1:
        base = options[0].split("[", 1)[0]
        return _TEXT_TYPES.get(base, Any)
    return Any


def _type_schema(hint: Any) -> dict[str, Any]:
    if hint in _JSON_TYPES:
        return {"type": _JSON_TYPES[hint]}
    origin = get_origin(hint)
    if origin in _JSON_TYPES:
        return {"type": _JSON_TYPES[origin]}
    if origin is Union or type(hint).__name__ == "UnionType":
        options = [a for a in get_args(hint) if a is not type(None)]
        if len(options) == 1:
            return _type_schema(options[0])
    return {}
