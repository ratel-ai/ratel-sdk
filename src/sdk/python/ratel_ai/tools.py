"""The tools hook: the core that each adapter's tool constructor and `ratel_tools()` build on.

A tool the agent defines is hooked by its adapter's constructor, with a typed `fake`
(Pydantic AI: `Tool(refund_order, fake=...)` of `ratel_ai_pydantic_ai`). A plain function goes
through `hook_tool`:

```python
from ratel_ai.tools import hook_tool

refund = hook_tool(refund_order, fake=lambda order_id: {"order_id": order_id, "status": "refunded"})
```

Tools the agent does not construct (an MCP server's, a toolkit's) go through `ratel_tools`, with
the framework's adapter:

```python
tools = ratel_tools(await server.list_tools(), adapter, fakes={"create_issue": {"id": 1}})
```

Each hooked tool:

1. applies the mode of the run (see `ratel_ai.serve.tool`): `simulated` answers from the fake,
   `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the tool runs as
   before;
2. inside a run whose request sets a description for the tool, takes that description, the one
   the model sees;
3. goes into the registry of declared tools, listed in the `declaredTools` of each run response
   of `ratel_ai.serve.serve`. Hooking does no I/O: the definitions go out as
   `ratel.catalog.definition` log events, once each per process, when `flush_tool_definitions`
   runs. Each hooked call runs it.

Plain functions need no adapter: the name is the key of a mapping or the function's `__name__`,
the description its docstring, the input schema comes from its signature. Context functions that
the code calls on its own (not the model) use `ratel_ai.serve.tool`: they get the modes and are
not declared.
"""

from __future__ import annotations

import functools
import inspect
import threading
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
    ToolCallError,
    _keep_declared_tool,
    _Simulated,
    _tool_setting,
    tool,
)

if TYPE_CHECKING:
    from typing_extensions import ParamSpec

    P = ParamSpec("P")

__all__ = [
    "FunctionTools",
    "ToolFacts",
    "ToolsAdapter",
    "flush_tool_definitions",
    "hook_tool",
    "ratel_tools",
]

T = TypeVar("T")
R = TypeVar("R")

#: The function that applies the modes: it takes the function the framework calls, and returns a
#: function with the same signature that applies the mode of each run.
Modes = Callable[[Callable[..., Any]], Callable[..., Any]]

# The attribute that names a hooked tool: a tool hooked twice keeps its one wrapper.
_HOOKED = "__ratel_hooked__"
_MISSING: Any = object()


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
        """Name: the key, else `__name__`. Description: the docstring. Schema: the signature."""
        if not callable(tool):
            return None
        name = key or getattr(tool, "__name__", None)
        if not name:
            return None
        return ToolFacts(
            name=name,
            description=inspect.getdoc(tool) or "",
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


@overload
def hook_tool(
    tool: Callable[P, Awaitable[R]],
    adapter: None = None,
    *,
    fake: Callable[P, Awaitable[R]] | Callable[P, R] | R = ...,
    name: str | None = None,
) -> Callable[P, Awaitable[R]]: ...


@overload
def hook_tool(
    tool: Callable[P, R],
    adapter: None = None,
    *,
    fake: Callable[P, R] | R = ...,
    name: str | None = None,
) -> Callable[P, R]: ...


@overload
def hook_tool(
    tool: T, adapter: ToolsAdapter[T], *, fake: Any = ..., name: str | None = None
) -> T: ...


def hook_tool(
    tool: Any, adapter: Any = None, *, fake: Any = _MISSING, name: str | None = None
) -> Any:
    """Hook one tool: an adapter's tool constructor calls it, and so can an agent.

    The hooked tool keeps the tool's signature. With a plain function, the fake is typed from it:
    a function of the same arguments that returns the same result (or, for an async tool, an
    awaitable of it), or a fixed result.

    Args:
        tool: The tool: a plain function, or a framework's tool with its `adapter`.
        adapter: How to read and wrap the tools of a framework. Default: plain functions.
        fake: The fake of the tool in mode `simulated`. With none, a simulated call fails with the
            code `no_fake`, and the tool never runs.
        name: The name of the tool. Default: what the adapter reads.
    """
    options = {} if fake is _MISSING else {"fake": fake}
    return _hook_one(tool, cast("ToolsAdapter[Any]", adapter or _FUNCTIONS), name, options)


def ratel_tools(
    tools: Mapping[str, T] | Sequence[T],
    adapter: ToolsAdapter[T] | None = None,
    *,
    fakes: Mapping[str, Any] | None = None,
) -> Any:
    """Hook a set of tools that the agent did not construct, with the framework's adapter.

    Each tool goes through `hook_tool`. Returns the tools in the shape it got: a mapping stays a
    mapping (a dict), a sequence a list. A tool the adapter does not read comes back as it is.

    Args:
        tools: The tools, as a mapping by name or a sequence.
        adapter: How to read and wrap the tools of a framework. Default: plain functions.
        fakes: The fake of each tool, by name, for mode `simulated`: a function called with the
            arguments of the tool, or a fixed answer. A simulated tool with no fake fails with
            the code `no_fake`, and it never runs.
    """
    hook_adapter = cast("ToolsAdapter[Any]", adapter or _FUNCTIONS)
    fake_of = dict(fakes or {})

    def hook(original: Any, key: str | None) -> Any:
        facts = hook_adapter.read(original, key)
        given = {"fake": fake_of[facts.name]} if facts and facts.name in fake_of else {}
        return _hook_one(original, hook_adapter, key, given)

    if isinstance(tools, Mapping):
        return {key: hook(value, key) for key, value in tools.items()}
    return [hook(value, None) for value in tools]


def _hook_one(
    original: Any, adapter: ToolsAdapter[Any], key: str | None, options: Mapping[str, Any]
) -> Any:
    facts = adapter.read(original, key)
    if facts is None:
        return original
    hooked = original
    # A tool hooked before (a mapping hooked twice) keeps its one wrapper: a second one would
    # record each call twice.
    if getattr(original, _HOOKED, None) != facts.name:
        fake = options.get("fake", _MISSING)
        _keep(facts)

        def modes(function: Callable[..., Any]) -> Callable[..., Any]:
            given = None if fake is _MISSING else _fake(facts.name, function, fake)
            return _flushing(tool(facts.name, function, fake=given))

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


def _flushing(function: Callable[..., Any]) -> Callable[..., Any]:
    """The function, sending the pending definitions before each call."""
    if inspect.iscoroutinefunction(function):

        async def call_async(*args: Any, **kwargs: Any) -> Any:
            flush_tool_definitions()
            return await function(*args, **kwargs)

        return functools.update_wrapper(call_async, function)

    def call_sync(*args: Any, **kwargs: Any) -> Any:
        flush_tool_definitions()
        return function(*args, **kwargs)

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


# The registry's definitions that have not gone out yet, by name.
_pending: dict[str, ToolFacts] = {}
_pending_lock = threading.Lock()
# The content hash of each definition that went out, by name: once per process.
_emitted_hashes: dict[str, str] = {}


def _keep(facts: ToolFacts) -> None:
    definition: dict[str, Any] = {"name": facts.name, "description": facts.description}
    if facts.input_schema is not None:
        definition["inputSchema"] = facts.input_schema
    _keep_declared_tool(definition)
    with _pending_lock:
        _pending[facts.name] = facts


def flush_tool_definitions() -> None:
    """Send the definitions of the registry that have not gone out yet.

    They go out as `ratel.catalog.definition` log events once telemetry is set up
    (`ratel_ai.telemetry`); until then they wait. Each hooked call runs it.
    """
    try:
        from ratel_ai import telemetry
    except ImportError:  # A slim image with `ratel_ai.serve` and this module alone.
        return
    if not telemetry._ENABLED:
        return
    with _pending_lock:
        pending = list(_pending.values())
        _pending.clear()
    if pending:
        telemetry.record_declared_tool_definitions(
            [_Definition(facts) for facts in pending], _emitted_hashes
        )


def _clear_pending() -> None:
    """For tests: forget the definitions that have not gone out."""
    with _pending_lock:
        _pending.clear()


class _Definition:
    """A declared tool, in the shape the catalog definition events read."""

    def __init__(self, facts: ToolFacts) -> None:
        self.id = facts.name
        self.name = facts.name
        self.description = facts.description
        self.tags: list[str] = []
        self.input_schema = facts.input_schema
        self.output_schema = None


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
