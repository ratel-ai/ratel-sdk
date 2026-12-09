"""Ratel for Pydantic AI: `serve(agent)`, `with_ratel(agent)` and `fake(tool, fn)`.

```python
from ratel_ai_pydantic_ai import fake, serve

serve(agent, fakes=[fake(refund_order, lambda order_id: {"status": "refunded"})])
```

`serve(agent)` answers Ratel's run contract with a Pydantic AI agent: each run calls `agent.run`
with the run's messages. Every tool of the agent (`@agent.tool`, `tools=`, toolsets and MCP
servers) answers in the mode the run request sets, shows the model the description the run sets,
and is in the agent's catalog.

`with_ratel(agent)` is the same agent for production: its catalog goes to Ratel at its first run
and again when it changes, and outside a sandbox run its tools run as before.
"""

from __future__ import annotations

import contextvars
import dataclasses
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from typing import Any, Concatenate, ParamSpec, TypeVar, overload

from pydantic import BaseModel
from pydantic_ai import RunContext
from pydantic_ai import Tool as _Tool
from pydantic_ai.agent import AbstractAgent, AgentRun, WrapperAgent
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    SystemPromptPart,
    TextPart,
    UserPromptPart,
)
from pydantic_ai.toolsets import AbstractToolset, CombinedToolset, ToolsetTool, WrapperToolset
from ratel_ai.serve import RunFn, ToolCallError, ToolFake, record_usage
from ratel_ai.tools import AgentCall, Modes, ToolFacts, agent_run, ratel_tools, serve_agent

__all__ = ["fake", "serve", "with_ratel"]

P = ParamSpec("P")
R = TypeVar("R")
AgentDepsT = TypeVar("AgentDepsT")
OutputDataT = TypeVar("OutputDataT")

# The RunContext of the tool call in progress: the modes see the tool's arguments only, and the
# call through the agent's toolsets gets its context back from here.
_call_context: contextvars.ContextVar[RunContext[Any]] = contextvars.ContextVar(
    "ratel_ai_pydantic_ai_ctx"
)


# --- fake ---------------------------------------------------------------------------------------


@overload
def fake(
    tool: Callable[Concatenate[RunContext[Any], P], Awaitable[R]],
    fn: Callable[P, Awaitable[R]] | Callable[P, R] | R,
) -> ToolFake: ...


@overload
def fake(
    tool: Callable[Concatenate[RunContext[Any], P], R], fn: Callable[P, R] | R
) -> ToolFake: ...


@overload
def fake(
    tool: Callable[P, Awaitable[R]], fn: Callable[P, Awaitable[R]] | Callable[P, R] | R
) -> ToolFake: ...


@overload
def fake(tool: Callable[P, R], fn: Callable[P, R] | R) -> ToolFake: ...


@overload
def fake(tool: _Tool[Any] | str, fn: Any) -> ToolFake: ...


def fake(tool: Any, fn: Any) -> ToolFake:
    """The fake of one tool in mode `simulated`, for the `fakes` of `serve`.

    - `fake(tool_function, fn)`: `fn` takes the tool's arguments (keyword arguments, without the
      `RunContext`) and returns its result; mypy checks both against the tool function. A value
      in place of `fn` is the answer of every call; `ratel_ai.serve.simulate()` asks Ratel.
    - `fake(pydantic_ai_tool, fn)`: by the `Tool`'s name.
    - `fake("name", fn)`: by name, for a tool you do not hold, such as an MCP server's.
    """
    if isinstance(tool, str):
        name = tool
    elif isinstance(tool, _Tool):
        name = tool.name
    elif callable(tool) and isinstance(getattr(tool, "__name__", None), str):
        name = tool.__name__
    else:
        raise TypeError("ratel: fake() takes a tool function, a pydantic_ai Tool or a tool's name")
    return ToolFake(tool=name, fake=fn)


# --- with_ratel ---------------------------------------------------------------------------------


@dataclasses.dataclass
class _RatelToolset(WrapperToolset[Any]):
    """All the agent's toolsets, with the run's modes and descriptions, in the agent's catalog."""

    agent: str = ""
    # The call that applies the modes, by tool name, from the latest `get_tools`.
    _calls: dict[str, tuple[Callable[..., Awaitable[Any]], dict[str, Any]]] = dataclasses.field(
        default_factory=dict
    )

    async def get_tools(self, ctx: RunContext[Any]) -> dict[str, ToolsetTool[Any]]:
        """The wrapped toolsets' tools, read and wrapped by the core at each step."""
        tools = await self.wrapped.get_tools(ctx)
        # Each step of the agent is its call path: the catalog goes out when it changed, also
        # when the model calls no tool.
        hooked: dict[str, ToolsetTool[Any]] = ratel_tools(
            tools, _ToolsetTools(self), agent=self.agent, send_now=True
        )
        return hooked

    async def call_tool(
        self, name: str, tool_args: dict[str, Any], ctx: RunContext[Any], tool: ToolsetTool[Any]
    ) -> Any:
        """Call a tool through the modes of the run."""
        entry = self._calls.get(name)
        if entry is None:
            return await self.wrapped.call_tool(name, tool_args, ctx, tool)
        call, defaults = entry
        # Pydantic AI fills in the defaults: leave them out, as the model did, so the recorded
        # arguments match the fixtures.
        args = {
            key: value
            for key, value in tool_args.items()
            if not (key in defaults and _equal(value, defaults[key]))
        }
        token = _call_context.set(ctx)
        try:
            return await call(**args)
        finally:
            _call_context.reset(token)


class _ToolsetTools:
    """How the tools of a Pydantic AI toolset map onto the core's `ratel_tools`."""

    def __init__(self, toolset: _RatelToolset) -> None:
        self.toolset = toolset

    def read(self, tool: ToolsetTool[Any], key: str | None) -> ToolFacts:
        """The name, description and argument schema that the model sees."""
        definition = tool.tool_def
        return ToolFacts(
            name=definition.name,
            description=definition.description or "",
            input_schema=dict(definition.parameters_json_schema),
        )

    def wrap(self, tool: ToolsetTool[Any], modes: Modes) -> ToolsetTool[Any]:
        """Keep the call with the modes for `call_tool`; return a copy of the tool."""
        name = tool.tool_def.name
        wrapped = self.toolset.wrapped

        async def execute(**args: Any) -> Any:
            return await wrapped.call_tool(name, args, _call_context.get(), tool)

        properties = tool.tool_def.parameters_json_schema.get("properties") or {}
        defaults = {
            key: schema["default"]
            for key, schema in properties.items()
            if isinstance(schema, dict) and "default" in schema
        }
        self.toolset._calls[name] = (modes(execute), defaults)
        return dataclasses.replace(tool)

    def describe(self, tool: ToolsetTool[Any], description: str) -> ToolsetTool[Any]:
        """A copy of the tool with the description the run sets."""
        return dataclasses.replace(
            tool, tool_def=dataclasses.replace(tool.tool_def, description=description)
        )


class RatelAgent(WrapperAgent[AgentDepsT, OutputDataT]):
    """A Pydantic AI agent whose tools follow Ratel: see `with_ratel`."""

    def __init__(self, wrapped: AbstractAgent[AgentDepsT, OutputDataT], *, name: str) -> None:
        """Wrap `wrapped`, whose catalog is named `name`."""
        super().__init__(wrapped)
        self.catalog_name = name

    @asynccontextmanager
    async def iter(
        self,
        user_prompt: Any = None,
        *,
        toolsets: Sequence[AbstractToolset[AgentDepsT]] | None = None,
        **options: Any,
    ) -> AsyncIterator[AgentRun[AgentDepsT, Any]]:
        """Run the agent with all its toolsets (and the run's) behind Ratel's modes."""
        combined = CombinedToolset([*self.wrapped.toolsets, *(toolsets or ())])
        ratel = _RatelToolset(combined, agent=self.catalog_name)
        # As Pydantic AI's durable agents do: the wrapped function toolset is in `ratel`.
        with self.wrapped.override(toolsets=[ratel], tools=[]):
            async with self.wrapped.iter(user_prompt, **options) as run:
                yield run


def with_ratel(
    agent: AbstractAgent[AgentDepsT, OutputDataT], *, name: str | None = None
) -> RatelAgent[AgentDepsT, OutputDataT]:
    """The agent with its tools on Ratel, for production and for `serve`.

    Every tool of the agent (`@agent.tool`, `tools=`, toolsets, MCP servers, and the toolsets of a
    run) is in the agent's catalog: it goes to Ratel at the first run, whether or not the model
    calls a tool, and again when it changes; never at import. Inside a sandbox run, each call
    answers in the run's mode and the model sees the run's descriptions; outside one, the tools
    run as before.

    Args:
        agent: The Pydantic AI agent.
        name: The agent's name in its catalog. Default: the agent's `name`.
    """
    if isinstance(agent, RatelAgent):
        return agent
    catalog = name or agent.name
    if not catalog:
        raise TypeError(
            "ratel: with_ratel needs the agent's name: Agent(..., name=...), or name=..."
        )
    return RatelAgent(agent, name=catalog)


# --- serve --------------------------------------------------------------------------------------


def serve(
    agent: AbstractAgent[AgentDepsT, Any],
    *,
    fakes: Sequence[ToolFake] = (),
    name: str | None = None,
    deps: Callable[[AgentCall], AgentDepsT] | None = None,
    **options: Any,
) -> None:
    """Serve a Pydantic AI agent on Ratel's run contract: the entry point of the agent's image.

    Each run calls `agent.run` with the run's input: its last user message as the prompt, and the
    messages before it as the message history. The output is the run's output (a Pydantic model
    as JSON). Its usage goes in the run response.

    Args:
        agent: The Pydantic AI agent.
        fakes: The fakes for mode `simulated`, from `fake`.
        name: The agent's name in its catalog. Default: the agent's `name`.
        deps: A function of the run (`call.params`, `call.run_id`) that returns the agent's deps.
        **options: The options of `ratel_ai.serve.serve`: `port`, `host`, `secrets`.
    """
    serve_agent(_runner(agent, name=name, deps=deps), fakes=fakes, **options)


def run_function(
    agent: AbstractAgent[AgentDepsT, Any],
    *,
    fakes: Sequence[ToolFake] = (),
    name: str | None = None,
    deps: Callable[[AgentCall], AgentDepsT] | None = None,
) -> RunFn:
    """The run function that `serve` serves, for `ratel_ai.serve.start_server` in tests."""
    return agent_run(_runner(agent, name=name, deps=deps), fakes=fakes)


def _runner(
    agent: AbstractAgent[AgentDepsT, Any],
    *,
    name: str | None,
    deps: Callable[[AgentCall], AgentDepsT] | None,
) -> Callable[[AgentCall], Awaitable[Any]]:
    ratel_agent = with_ratel(agent, name=name)

    async def run(call: AgentCall) -> Any:
        prompt, history = _prompt_and_history(call.messages)
        kwargs: dict[str, Any] = {"message_history": history} if history else {}
        if deps is not None:
            kwargs["deps"] = deps(call)
        result = await ratel_agent.run(prompt, **kwargs)
        usage = result.usage
        record_usage(input_tokens=usage.input_tokens, output_tokens=usage.output_tokens)
        return _json_output(result.output)

    return run


def _prompt_and_history(messages: list[dict[str, Any]]) -> tuple[str | None, list[ModelMessage]]:
    """The last user message as the prompt, and the messages before it as Pydantic AI messages."""
    history: list[ModelMessage] = []
    for message in messages:
        role, content = message["role"], _text(message["content"])
        if role == "user":
            history.append(ModelRequest(parts=[UserPromptPart(content)]))
        elif role == "system":
            history.append(ModelRequest(parts=[SystemPromptPart(content)]))
        elif role == "assistant":
            history.append(ModelResponse(parts=[TextPart(content)]))
        else:
            raise ToolCallError(
                "invalid_input",
                f"Pydantic AI takes no {role} message without its tool call: "
                "send system, user and assistant messages.",
            )
    if history and messages[-1]["role"] == "user":
        last = history.pop()
        part = last.parts[0]
        assert isinstance(part, UserPromptPart)
        return str(part.content), history
    return None, history


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        texts = [part.get("text") for part in content if isinstance(part, dict)]
        if texts and all(isinstance(text, str) for text in texts):
            return "".join(str(text) for text in texts)
    raise ToolCallError(
        "invalid_input", "A message's content must be text, or a list of text parts."
    )


def _json_output(output: Any) -> Any:
    if isinstance(output, BaseModel):
        return output.model_dump(mode="json")
    if dataclasses.is_dataclass(output) and not isinstance(output, type):
        return dataclasses.asdict(output)
    return output


def _equal(value: Any, default: Any) -> bool:
    try:
        return bool(value is default or value == default)
    except Exception:
        return False
