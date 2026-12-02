"""The Pydantic AI mapping of Ratel's tools hook.

```python
from pydantic_ai import Agent
from ratel_ai.tools import ratel_tools
from ratel_pydantic_ai import pydantic_ai

agent = Agent(model, tools=ratel_tools([lookup_order, refund_order], pydantic_ai, fakes=FAKES))
```

`pydantic_ai` tells `ratel_ai.tools.ratel_tools` how to read a Pydantic AI tool (name, description
and JSON schema of the arguments, as Pydantic AI shows them to the model), how to wrap the function
it calls, and how to set its description. It takes a list of tool functions and `pydantic_ai.Tool`
objects, the shape `Agent(tools=...)` takes, and returns the same kinds: a function stays a function
and a `Tool` stays a `Tool`. Inside a run that sets a description for a tool function, that function
comes back as a `Tool` with that description.

A tool that takes a `RunContext` gets it as before. Its fake does not: a fake takes the arguments
of the tool only.
"""

from __future__ import annotations

import contextvars
import copy
import dataclasses
import functools
import inspect
from collections.abc import Callable
from typing import Any, cast

from pydantic_ai import Tool
from ratel_ai.tools import Modes, ToolFacts, ToolsAdapter

__all__ = ["PydanticAITools", "pydantic_ai"]

# The RunContext of the call in progress: the modes see the arguments of a tool only, and the
# real function gets its context back from here.
_run_context: contextvars.ContextVar[Any] = contextvars.ContextVar("ratel_pydantic_ai_ctx")


class PydanticAITools:
    """How Pydantic AI tools map onto the tools hook: `read`, `wrap` and `describe`."""

    def read(self, tool: Any, key: str | None) -> ToolFacts | None:
        """The facts of a tool as Pydantic AI shows it to the model, or None for anything else."""
        if isinstance(tool, Tool):
            definition: Tool[Any] = tool
        elif callable(tool) and hasattr(tool, "__name__"):
            definition = Tool(tool)
        else:
            return None
        if key is not None and key != definition.name:
            raise ValueError(
                f"ratel: the key {key!r} is not the name of its tool, {definition.name!r}. "
                "The name of a tool is the name the model sees."
            )
        return ToolFacts(
            name=definition.name,
            description=definition.description or "",
            input_schema=dict(definition.function_schema.json_schema),
        )

    def wrap(self, tool: Any, modes: Modes) -> Any:
        """A copy of the tool whose function applies the modes."""
        if not isinstance(tool, Tool):
            return _with_modes(tool, Tool(tool).takes_ctx, modes)
        hooked = copy.copy(tool)
        function = _with_modes(tool.function, tool.takes_ctx, modes)
        hooked.function = function
        hooked.function_schema = dataclasses.replace(tool.function_schema, function=function)
        return hooked

    def describe(self, tool: Any, description: str) -> Any:
        """A copy of the tool with another description; a function becomes a `Tool`."""
        if not isinstance(tool, Tool):
            return Tool(tool, description=description)
        described = copy.copy(tool)
        described.description = description
        return described


#: The adapter to pass to `ratel_ai.tools.ratel_tools`: `ratel_tools(tools, pydantic_ai)`.
#: It has no `execute`, so it does not take `discovery=`. The core reads `describe` and `execute`
#: only when it needs them, and its `ToolsAdapter` protocol lists both: the cast says that this
#: adapter is one.
pydantic_ai: ToolsAdapter[Any] = cast("ToolsAdapter[Any]", PydanticAITools())


def _with_modes(function: Callable[..., Any], takes_ctx: bool, modes: Modes) -> Callable[..., Any]:
    """A function that Pydantic AI calls as it calls `function`, and that applies the modes.

    The modes see the arguments by name, with no `RunContext`, as the run request, the fixtures and
    the fakes name them.
    """
    signature = inspect.signature(function)
    parameters = list(signature.parameters.values())
    ctx_name = parameters[0].name if takes_ctx and parameters else None
    kinds = {parameter.name: parameter.kind for parameter in parameters}
    defaults = {parameter.name: parameter.default for parameter in parameters}

    def arguments_of(args: tuple[Any, ...], kwargs: dict[str, Any]) -> tuple[Any, dict[str, Any]]:
        bound = signature.bind(*args, **kwargs)
        ctx = None
        arguments: dict[str, Any] = {}
        for name, value in bound.arguments.items():
            if name == ctx_name:
                ctx = value
            elif kinds[name] is inspect.Parameter.VAR_KEYWORD:
                arguments.update(value)
            elif not _is_default(value, defaults.get(name, inspect.Parameter.empty)):
                # Pydantic AI fills in the defaults: leave them out, as the model did.
                arguments[name] = value
        return ctx, arguments

    def call_args(arguments: dict[str, Any]) -> tuple[list[Any], dict[str, Any]]:
        args: list[Any] = [_run_context.get(None)] if ctx_name else []
        kwargs = dict(arguments)
        for parameter in parameters:
            if parameter.name not in kwargs:
                continue
            if parameter.kind is inspect.Parameter.POSITIONAL_ONLY:
                args.append(kwargs.pop(parameter.name))
            elif parameter.kind is inspect.Parameter.VAR_POSITIONAL:
                args.extend(kwargs.pop(parameter.name))
        return args, kwargs

    if inspect.iscoroutinefunction(function):

        async def execute_async(**arguments: Any) -> Any:
            args, kwargs = call_args(arguments)
            return await function(*args, **kwargs)

        moded_async = modes(execute_async)

        async def call_async(*args: Any, **kwargs: Any) -> Any:
            ctx, arguments = arguments_of(args, kwargs)
            token = _run_context.set(ctx)
            try:
                return await moded_async(**arguments)
            finally:
                _run_context.reset(token)

        return functools.update_wrapper(call_async, function)

    def execute(**arguments: Any) -> Any:
        args, kwargs = call_args(arguments)
        return function(*args, **kwargs)

    moded = modes(execute)

    def call(*args: Any, **kwargs: Any) -> Any:
        ctx, arguments = arguments_of(args, kwargs)
        token = _run_context.set(ctx)
        try:
            return moded(**arguments)
        finally:
            _run_context.reset(token)

    return functools.update_wrapper(call, function)


def _is_default(value: Any, default: Any) -> bool:
    if default is inspect.Parameter.empty:
        return False
    try:
        return bool(value is default or value == default)
    except Exception:
        return False
