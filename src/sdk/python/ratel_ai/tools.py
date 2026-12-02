"""The tools hook: `ratel_tools()`, the one call a Python agent adds to its tools.

```python
from ratel_ai.tools import ratel_tools

tools = ratel_tools([lookup_order, refund_order], fakes={"refund_order": {"status": "refunded"}})
```

The signature is `ratel_tools(tools, adapter, *, fakes, declare, discovery)`. The adapter (a
`ToolsAdapter`) maps a framework's tool objects onto the hook; plain functions need none.

For each tool it:

1. declares its definition to Ratel (name, description, input schema): as the
   `ratel.catalog.definition` log events that a catalog emits, when OpenTelemetry is set up, and in
   the `declaredTools` of each run response of `ratel_ai.serve.serve`;
2. applies the mode of the run (see `ratel_ai.serve.tool`): `simulated` answers from the fake,
   `recorded` from the fixtures of the run, `live` runs the tool. Outside a run, the tool runs as
   before;
3. inside a run whose request sets a description for the tool, sets that description, the one the
   model sees.

Tool discovery is opt-in: with `discovery=ratel(...)`, the hook also registers the tools in that
instance's catalog (`await discovery_ready(tools)` settles it). Without it, nothing builds a
catalog. Plain functions work as they are: the name is the key of a mapping or the function's
`__name__`, the description its docstring, the input schema comes from its signature. Context
functions that the code calls on its own (not the model) use
`ratel_ai.serve.tool`: they get the modes and are not declared.
"""

from __future__ import annotations

import inspect
import typing
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Generic, Protocol, TypeVar, Union, cast, get_args, get_origin

from ratel_ai.serve import (
    ToolCallError,
    _keep_declared_tool,
    _Simulated,
    _tool_setting,
    tool,
)

__all__ = [
    "FunctionTools",
    "ToolFacts",
    "ToolsAdapter",
    "discovery_ready",
    "ratel_tools",
]

T = TypeVar("T")

#: The function that applies the modes: it takes the function the framework calls, and returns a
#: function with the same signature that applies the mode of each run.
Modes = Callable[[Callable[..., Any]], Callable[..., Any]]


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

    Each method returns a copy. `describe` and `execute` are optional: without `describe`, a run
    that sets a description fails with `override_unsupported`; tool discovery needs `execute`.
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

    def execute(self, tool: T, args: dict[str, Any]) -> Any:
        """Run a tool with its arguments outside the framework (sync, or an awaitable)."""
        ...


class FunctionTools(Generic[T]):
    """The mapping of plain functions: the default of `ratel_tools`."""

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
        """The wrapped function is already a copy: set its docstring."""
        tool.__doc__ = description
        return tool

    def execute(self, tool: Any, args: dict[str, Any]) -> Any:
        """Call the function with the arguments as keywords."""
        return tool(**args)


_emitted_hashes: dict[str, str] = {}
_FUNCTIONS: FunctionTools[Any] = FunctionTools()
# The registration of the tools of each call with `discovery`, by the id of what it returned.
_registrations: dict[int, Awaitable[None]] = {}


def ratel_tools(
    tools: Mapping[str, T] | Sequence[T],
    adapter: ToolsAdapter[T] | None = None,
    *,
    fakes: Mapping[str, Any] | None = None,
    declare: bool = True,
    discovery: Any = None,
) -> Any:
    """Declare the tools, apply the modes of each run and the description that a run sets.

    Returns the tools in the shape it got: a mapping stays a mapping (a dict), a sequence a list.

    Args:
        tools: The tools, as a mapping by name or a sequence.
        fakes: The fake of each tool, by name, for mode `simulated`: a function called with the
            arguments of the tool (async when the tool is async), or a fixed answer. A simulated
            tool with no fake fails with the code `no_fake`, and it never runs.
        adapter: How to read and wrap the tools of a framework. Default: plain functions.
        fakes: The fake of each tool, by name (see above).
        declare: Declare the definitions to Ratel. Default: True.
        discovery: A `ratel(...)` instance, to opt in to tool discovery: the tools are also
            registered in its catalog, and a call through the catalog applies the same modes.
            Default: None, and nothing builds a catalog.
    """
    hook_mapping = cast("ToolsAdapter[Any]", adapter or _FUNCTIONS)
    if discovery is not None and not callable(getattr(hook_mapping, "execute", None)):
        raise TypeError("ratel: tool discovery needs an adapter with execute")
    discovered: list[tuple[ToolFacts, Any]] = []
    fake_of = dict(fakes or {})
    declared: list[ToolFacts] = []

    def hook(original: Any, key: str | None) -> Any:
        facts = hook_mapping.read(original, key)
        if facts is None:
            return original
        declared.append(facts)

        def modes(function: Callable[..., Any]) -> Callable[..., Any]:
            return tool(facts.name, function, fake=_fake(facts.name, function, fake_of))

        hooked = hook_mapping.wrap(original, modes)
        setting = _tool_setting(facts.name)
        description = setting.get("description") if setting else None
        if isinstance(description, str) and description != facts.description:
            describe = getattr(hook_mapping, "describe", None)
            if not callable(describe):
                raise ToolCallError(
                    "override_unsupported",
                    f"The run sets a description for the tool {facts.name}, "
                    "and this framework cannot change it.",
                )
            hooked = describe(hooked, description)
        if discovery is not None:
            discovered.append((facts, hooked))
        return hooked

    if isinstance(tools, Mapping):
        result: Any = {key: hook(value, key) for key, value in tools.items()}
    else:
        result = [hook(value, None) for value in tools]
    if declare:
        _declare(declared)
    if discovery is not None:
        _registrations[id(result)] = _register(discovery, hook_mapping, discovered)
    return result


def discovery_ready(tools: Any) -> Awaitable[None]:
    """The registration of tools that `ratel_tools` returned with `discovery`.

    Await it: it drives the catalog's dense preparation and raises when the catalog refused the
    tools. For tools hooked without `discovery`, it completes at once.
    """
    pending = _registrations.pop(id(tools), None)
    return pending if pending is not None else _done()


async def _done() -> None:
    return None


def _register(
    discovery: Any, adapter: ToolsAdapter[Any], discovered: Sequence[tuple[ToolFacts, Any]]
) -> Awaitable[None]:
    # Loaded only here: tool discovery is the one path that needs the native engine.
    from ratel_ai.catalog import ExecutableTool

    def executor(hooked: Any) -> Callable[[dict[str, Any]], Any]:
        # The hooked tool already applies the mode of the run.
        return lambda args: adapter.execute(hooked, dict(args or {}))

    batch = [
        ExecutableTool(
            id=facts.name,
            name=facts.name,
            description=facts.description,
            input_schema=facts.input_schema if isinstance(facts.input_schema, dict) else {},
            output_schema={},
            execute=executor(hooked),
        )
        for facts, hooked in discovered
    ]
    return cast("Awaitable[None]", discovery.tools.register(batch))


def _fake(
    name: str, function: Callable[..., Any], fakes: Mapping[str, Any]
) -> Callable[..., Any] | None:
    if name not in fakes:
        return None
    fake = fakes[name]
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


def _declare(declared: Sequence[ToolFacts]) -> None:
    definitions = []
    for facts in declared:
        definition: dict[str, Any] = {"name": facts.name, "description": facts.description}
        if facts.input_schema is not None:
            definition["inputSchema"] = facts.input_schema
        _keep_declared_tool(definition)
        definitions.append(_Definition(facts))
    try:
        from ratel_ai.telemetry import record_declared_tool_definitions
    except ImportError:  # A slim image with `ratel_ai.serve` and this module alone.
        return
    record_declared_tool_definitions(definitions, _emitted_hashes)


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
