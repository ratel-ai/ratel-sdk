"""Ratel for the OpenAI Agents SDK: `serve(agent)`, `with_ratel(agent)` and `fake(tool, fn)`.

```python
from ratel_ai_openai_agents import fake, serve

serve(agent, fakes=[fake(refund_order, lambda order_id: {"status": "refunded"})])
```

`serve(agent)` answers Ratel's run contract with an OpenAI Agents SDK agent: each run calls
`Runner.run` with the run's messages. Every function tool of the agent (`@function_tool`,
`FunctionTool`, an agent's `as_tool`) and every tool of its MCP servers answers in the mode the
run request sets, shows the model the description the run sets, and is in the agent's catalog.

`with_ratel(agent)` is the same agent for production: its catalog goes to Ratel at its first run,
whether or not the model calls a tool, and again when it changes, and outside a sandbox run its
tools run as before.
"""

from __future__ import annotations

import asyncio
import contextvars
import copy
import dataclasses
import json
import threading
import weakref
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, TypeVar, cast

from agents import Agent, FunctionTool, Handoff, RunContextWrapper, Runner, Tool
from agents.mcp import MCPServer
from mcp.types import CallToolResult, TextContent
from pydantic import BaseModel
from ratel_ai.serve import RunFn, ToolCallError, ToolFake, record_usage
from ratel_ai.tools import (
    AgentCall,
    Modes,
    ToolFacts,
    ToolsAdapter,
    agent_run,
    ratel_tools,
    serve_agent,
)

__all__ = ["fake", "serve", "with_ratel"]

AgentT = TypeVar("AgentT", bound=Agent[Any])

# The modes of the MCP tool call in progress: the function tool that the SDK makes of an MCP tool
# sets them, and the server's `call_tool` (a `_RatelServer`) applies them to the call.
_mcp_modes: contextvars.ContextVar[Callable[..., Callable[..., Awaitable[Any]]] | None] = (
    contextvars.ContextVar("ratel_ai_openai_agents_mcp_modes", default=None)
)

# The refusals of the run in progress (`no_fake`, `no_fixture`, ...). The SDK turns a tool's error
# into a `UserError`, or into a message to the model for an MCP tool: `serve` fails the run with
# the first refusal instead.
_refusals: contextvars.ContextVar[list[ToolCallError] | None] = contextvars.ContextVar(
    "ratel_ai_openai_agents_refusals", default=None
)


# --- fake ---------------------------------------------------------------------------------------


def fake(tool: FunctionTool | Callable[..., Any] | str, fn: Any) -> ToolFake:
    """The fake of one tool in mode `simulated`, for the `fakes` of `serve`.

    - `fake(function_tool, fn)`: by the `FunctionTool`'s name, the name the model sees. `fn`
      takes the tool's arguments as keyword arguments and returns its result; sync or async.
    - A value in place of `fn` is the answer of every call; `ratel_ai.serve.simulate()` asks
      Ratel.
    - `fake("name", fn)`: by name, for a tool you do not hold, such as an MCP server's.
    """
    if isinstance(tool, str):
        name = tool
    elif isinstance(tool, FunctionTool):
        name = tool.name
    elif callable(tool) and isinstance(getattr(tool, "__name__", None), str):
        name = tool.__name__
    else:
        raise TypeError("ratel: fake() takes a FunctionTool, a tool function or a tool's name")
    return ToolFake(tool=name, fake=fn)


# --- with_ratel ---------------------------------------------------------------------------------


class RatelAgent(Agent[Any]):
    """An agent whose tools follow Ratel: see `with_ratel`. Its class names the catalog."""

    ratel_catalog: str = ""
    ratel_base: type = Agent

    async def get_all_tools(self, run_context: RunContextWrapper[Any]) -> list[Tool]:
        """The agent's tools, read and wrapped by the core at each turn."""
        tools = await super().get_all_tools(run_context)
        adapter: ToolsAdapter[Any] = _FunctionTools()
        # Each turn is the agent's call path: the catalog goes out when it changed, also when the
        # model calls no tool.
        hooked: list[Tool] = ratel_tools(tools, adapter, agent=self.ratel_catalog, send_now=True)
        return hooked


# The class of a `RatelAgent` per class of agent and catalog name: `Agent.clone` and the SDK's own
# copies keep the class, so they keep the catalog.
_classes: dict[tuple[type, str], type] = {}
_classes_lock = threading.Lock()


def _ratel_class(cls: type, catalog: str) -> type:
    with _classes_lock:
        made = _classes.get((cls, catalog))
        if made is None:
            made = type(
                cls.__name__,
                (RatelAgent, cls),
                {"ratel_catalog": catalog, "ratel_base": cls, "__module__": cls.__module__},
            )
            _classes[(cls, catalog)] = made
        return made


class _FunctionTools:
    """How the tools of an OpenAI Agents SDK agent map onto the core's `ratel_tools`.

    Function tools only: the SDK makes one of each MCP tool. Hosted tools (web search, file
    search, code interpreter, hosted MCP, image generation) and the local computer, shell and
    apply-patch tools are left as they are.
    """

    def read(self, tool: Any, key: str | None) -> ToolFacts | None:
        """The name, description and argument schema that the model sees."""
        if not isinstance(tool, FunctionTool):
            return None
        return ToolFacts(
            name=tool.name,
            description=tool.description or "",
            input_schema=copy.deepcopy(tool.params_json_schema),
        )

    def wrap(self, tool: Any, modes: Modes) -> FunctionTool:
        """A copy of the tool whose invocation applies the modes."""
        original = tool.on_invoke_tool
        if _is_mcp_tool(tool):
            # The modes go round the server's `call_tool`: the SDK still turns the result into
            # the model's message, so the model sees the same shape in every mode.
            async def invoke_mcp(ctx: Any, input: str) -> Any:
                token = _mcp_modes.set(modes)
                try:
                    return await original(ctx, input)
                finally:
                    _mcp_modes.reset(token)

            invoke: Callable[[Any, str], Awaitable[Any]] = invoke_mcp
        else:

            async def invoke_function(ctx: Any, input: str) -> Any:
                async def execute(**args: Any) -> Any:
                    return await original(ctx, input)

                with _refusal_kept():
                    return await modes(execute)(**_arguments(input))

            invoke = invoke_function
        hooked: FunctionTool = copy.copy(tool)
        hooked.on_invoke_tool = invoke
        return hooked

    def describe(self, tool: Any, description: str) -> FunctionTool:
        """A copy of the tool with the description the run sets."""
        described: FunctionTool = copy.copy(tool)
        described.description = description
        return described


def _is_mcp_tool(tool: FunctionTool) -> bool:
    # The SDK marks the function tool it makes of an MCP tool with the server and the tool.
    return getattr(tool, "_mcp_tool_binding", None) is not None


def _arguments(input: str) -> dict[str, Any]:
    try:
        value = json.loads(input) if input else {}
    except ValueError:
        return {"input": input}
    return value if isinstance(value, dict) else {"value": value}


class _refusal_kept:
    """Keep a refusal of the modes for `serve`, and let it go on."""

    def __enter__(self) -> None:
        return None

    def __exit__(self, kind: Any, error: BaseException | None, traceback: Any) -> None:
        refusals = _refusals.get()
        if isinstance(error, ToolCallError) and refusals is not None:
            refusals.append(error)


class _RatelServer(MCPServer):
    """An MCP server of the agent whose `call_tool` applies the modes of the run.

    Everything else is the server's own: it connects, lists and closes as before.
    """

    def __init__(self, wrapped: MCPServer) -> None:
        """Wrap `wrapped`; its settings stay its own. `MCPServer.__init__` would reset them."""
        self.wrapped = wrapped

    def __getattr__(self, name: str) -> Any:
        # The settings the SDK reads (`use_structured_content`, approvals, failure function,
        # tool meta, guardrails, session) are the wrapped server's.
        if name == "wrapped":
            raise AttributeError(name)
        return getattr(self.wrapped, name)

    @property
    def name(self) -> str:
        """The wrapped server's name."""
        return self.wrapped.name

    @property
    def cached_tools(self) -> Any:
        """The wrapped server's cached tools."""
        return self.wrapped.cached_tools

    async def connect(self) -> None:
        """Connect the wrapped server."""
        await cast(Any, self.wrapped).connect()

    async def cleanup(self) -> None:
        """Close the wrapped server."""
        await cast(Any, self.wrapped).cleanup()

    async def __aenter__(self) -> _RatelServer:
        """`async with`: connect the wrapped server."""
        await self.connect()
        return self

    async def __aexit__(self, *exc: Any) -> None:
        """Close the wrapped server."""
        await self.cleanup()

    async def list_tools(self, run_context: Any = None, agent: Any = None) -> Any:
        """The wrapped server's tools: the agent wraps the function tools the SDK makes of them."""
        return await self.wrapped.list_tools(run_context, agent)

    async def call_tool(
        self, tool_name: str, arguments: dict[str, Any] | None, meta: dict[str, Any] | None = None
    ) -> CallToolResult:
        """Call a tool through the modes of the run."""
        modes = _mcp_modes.get()
        if modes is None:
            return await self._call(tool_name, arguments, meta)
        answered: list[CallToolResult] = []

        async def execute(**args: Any) -> Any:
            result = await self._call(tool_name, args, meta)
            answered.append(result)
            return _value_of(result)

        with _refusal_kept():
            value = await modes(execute)(**(arguments or {}))
        # Live: the server's own result. Simulated and recorded: the value as a server's result.
        return answered[-1] if answered else _result_of(value)

    async def _call(
        self, tool_name: str, arguments: dict[str, Any] | None, meta: dict[str, Any] | None
    ) -> CallToolResult:
        if meta is None:
            return await self.wrapped.call_tool(tool_name, arguments)
        return await self.wrapped.call_tool(tool_name, arguments, meta=meta)

    async def list_prompts(self) -> Any:
        """The wrapped server's prompts."""
        return await self.wrapped.list_prompts()

    async def get_prompt(self, name: str, arguments: dict[str, Any] | None = None) -> Any:
        """One of the wrapped server's prompts."""
        return await self.wrapped.get_prompt(name, arguments)

    async def list_resources(self, cursor: str | None = None) -> Any:
        """The wrapped server's resources."""
        return await self.wrapped.list_resources(cursor)

    async def list_resource_templates(self, cursor: str | None = None) -> Any:
        """The wrapped server's resource templates."""
        return await self.wrapped.list_resource_templates(cursor)

    async def read_resource(self, uri: str) -> Any:
        """One of the wrapped server's resources."""
        return await self.wrapped.read_resource(uri)


def _value_of(result: CallToolResult) -> Any:
    """An MCP result as JSON, for the run response and the fixtures."""
    # `mcp` 2 names the fields in snake case, `mcp` 1 in camel case: the SDK takes both.
    structured = _field(result, "structured_content", "structuredContent")
    if structured is not None and not _field(result, "is_error", "isError"):
        return structured
    texts = [item.text for item in result.content if isinstance(item, TextContent)]
    if len(texts) == 1 and len(result.content) == 1:
        try:
            return json.loads(texts[0])
        except ValueError:
            return texts[0]
    return [item.model_dump(mode="json", exclude_none=True) for item in result.content]


def _field(result: CallToolResult, *names: str) -> Any:
    for name in names:
        value = getattr(result, name, None)
        if value is not None:
            return value
    return None


def _result_of(value: Any) -> CallToolResult:
    """A fake's or a fixture's value as an MCP result: its JSON as text."""
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return CallToolResult(content=[TextContent(type="text", text=text)])


def with_ratel(agent: AgentT, *, name: str | None = None) -> AgentT:
    """The agent with its tools on Ratel, for production and for `serve`.

    Returns a clone of the agent (`agent.clone`): every function tool and every tool of its MCP
    servers is in the agent's catalog. The catalog goes to Ratel at the first run, whether or not
    the model calls a tool, and again when it changes; never at import. Inside a sandbox run,
    each call answers in the run's mode and the model sees the run's descriptions; outside one,
    the tools run as before. The agents it
    hands off to (listed, or through `handoff(agent)`) get the same, each with its own catalog.
    The agent you pass stays as it was.

    Args:
        agent: The OpenAI Agents SDK agent.
        name: The agent's name in its catalog. Default: the agent's `name`.
    """
    return _with_ratel(agent, name, {})


def _with_ratel(agent: AgentT, name: str | None, seen: dict[int, Agent[Any]]) -> AgentT:
    if isinstance(agent, RatelAgent) and (name is None or name == agent.ratel_catalog):
        return agent
    if id(agent) in seen:
        return cast(AgentT, seen[id(agent)])
    catalog = name or agent.name
    if not catalog:
        raise TypeError("ratel: with_ratel needs the agent's name: Agent(name=...), or name=...")
    cls = agent.ratel_base if isinstance(agent, RatelAgent) else type(agent)
    clone = agent.clone(
        mcp_servers=[
            server if isinstance(server, _RatelServer) else _RatelServer(server)
            for server in agent.mcp_servers
        ]
    )
    clone.__class__ = _ratel_class(cls, catalog)
    seen[id(agent)] = clone
    clone.handoffs = [_handed_to(handoff, seen) for handoff in agent.handoffs]
    return cast(AgentT, clone)


def _handed_to(handoff: Any, seen: dict[int, Agent[Any]]) -> Any:
    """A handoff whose agent is on Ratel: an agent as `with_ratel` makes it, a `Handoff` copied."""
    if isinstance(handoff, Agent):
        return _with_ratel(handoff, None, seen)
    if not isinstance(handoff, Handoff):
        return handoff
    target = _target_of(handoff)
    # The agent `handoff()` made it for, known now: its MCP servers connect with the run.
    known = _with_ratel(target, None, seen) if isinstance(target, Agent) else None
    invoke = handoff.on_invoke_handoff

    async def invoke_on_ratel(ctx: RunContextWrapper[Any], input_json: str) -> Any:
        handed = await invoke(ctx, input_json)
        if known is not None and handed is target:
            return known
        # A custom `Handoff` names its agent only now: its tools still follow the run.
        return _with_ratel(handed, None, {}) if isinstance(handed, Agent) else handed

    copied: Handoff[Any, Any] = copy.copy(handoff)
    copied.on_invoke_handoff = invoke_on_ratel
    if known is not None:
        # The SDK reads the target through a weak reference: `invoke_on_ratel` keeps it alive.
        copied._agent_ref = weakref.ref(known)
    return copied


def _target_of(handoff: Handoff[Any, Any]) -> Any:
    ref = getattr(handoff, "_agent_ref", None)
    return ref() if ref is not None else None


# --- serve --------------------------------------------------------------------------------------


def serve(
    agent: Agent[Any],
    *,
    fakes: Sequence[ToolFake] = (),
    name: str | None = None,
    context: Callable[[AgentCall], Any] | None = None,
    max_turns: int | None = None,
    **options: Any,
) -> None:
    """Serve an OpenAI Agents SDK agent on Ratel's run contract: the entry point of its image.

    Each run calls `Runner.run` with the run's input as messages. The output is the run's final
    output (a Pydantic model or a dataclass as JSON). Its usage goes in the run response. For each
    run, it connects the agent's MCP servers that are not connected, and closes them after.

    Args:
        agent: The OpenAI Agents SDK agent.
        fakes: The fakes for mode `simulated`, from `fake`.
        name: The agent's name in its catalog. Default: the agent's `name`.
        context: A function of the run (`call.params`, `call.run_id`) that returns the run's
            context object, the `context` of `Runner.run`.
        max_turns: The `max_turns` of `Runner.run`. Default: the SDK's.
        **options: The options of `ratel_ai.serve.serve`: `port`, `host`, `secrets`.
    """
    serve_agent(
        _runner(agent, name=name, context=context, max_turns=max_turns), fakes=fakes, **options
    )


def run_function(
    agent: Agent[Any],
    *,
    fakes: Sequence[ToolFake] = (),
    name: str | None = None,
    context: Callable[[AgentCall], Any] | None = None,
    max_turns: int | None = None,
) -> RunFn:
    """The run function that `serve` serves, for `ratel_ai.serve.start_server` in tests."""
    return agent_run(_runner(agent, name=name, context=context, max_turns=max_turns), fakes=fakes)


def _runner(
    agent: Agent[Any],
    *,
    name: str | None,
    context: Callable[[AgentCall], Any] | None,
    max_turns: int | None,
) -> Callable[[AgentCall], Awaitable[Any]]:
    ratel_agent = with_ratel(agent, name=name)

    async def run(call: AgentCall) -> Any:
        items = _input_items(call.messages)
        kwargs: dict[str, Any] = {}
        if context is not None:
            kwargs["context"] = context(call)
        if max_turns is not None:
            kwargs["max_turns"] = max_turns
        refusals: list[ToolCallError] = []
        token = _refusals.set(refusals)
        try:
            async with _connected(ratel_agent):
                try:
                    result = await Runner.run(ratel_agent, items, **kwargs)
                except Exception as error:
                    if refusals:
                        raise refusals[0] from error
                    raise
        finally:
            _refusals.reset(token)
        if refusals:
            raise refusals[0]
        usage = result.context_wrapper.usage
        record_usage(input_tokens=usage.input_tokens, output_tokens=usage.output_tokens)
        return _json_output(result.final_output)

    return run


# One lock per MCP server that `serve` connects: two runs at once never share its session.
_server_locks: weakref.WeakKeyDictionary[MCPServer, threading.Lock] = weakref.WeakKeyDictionary()
_server_locks_lock = threading.Lock()


class _connected:
    """Connect the agents' MCP servers that are not connected, for one run; close them after.

    A server of the SDK is connected when its `session` is set. Each run has its own event loop,
    and a session lives on the loop that opened it.
    """

    def __init__(self, agent: Agent[Any]) -> None:
        self.servers = _unconnected(agent)
        self.opened: list[tuple[MCPServer, threading.Lock]] = []

    async def __aenter__(self) -> None:
        try:
            for server in self.servers:
                with _server_locks_lock:
                    lock = _server_locks.setdefault(server, threading.Lock())
                await asyncio.to_thread(lock.acquire)
                try:
                    await cast(Any, server).connect()
                except BaseException:
                    lock.release()
                    raise
                self.opened.append((server, lock))
        except BaseException:
            await self.__aexit__(None, None, None)
            raise

    async def __aexit__(self, *exc: Any) -> None:
        while self.opened:
            server, lock = self.opened.pop()
            try:
                await cast(Any, server).cleanup()
            finally:
                lock.release()


def _unconnected(agent: Agent[Any]) -> list[MCPServer]:
    servers: list[MCPServer] = []
    seen: set[int] = set()

    def visit(item: Agent[Any]) -> None:
        if id(item) in seen:
            return
        seen.add(id(item))
        for server in item.mcp_servers:
            inner = server.wrapped if isinstance(server, _RatelServer) else server
            if getattr(inner, "session", "") is None and inner not in servers:
                servers.append(inner)
        for handoff in item.handoffs:
            target = _target_of(handoff) if isinstance(handoff, Handoff) else handoff
            if isinstance(target, Agent):
                visit(target)

    visit(agent)
    return servers


_ROLES = {"system", "user", "assistant"}


def _input_items(messages: list[dict[str, Any]]) -> list[Any]:
    """The run's messages as the input items of `Runner.run`."""
    items: list[Any] = []
    for message in messages:
        role = message["role"]
        if role not in _ROLES:
            raise ToolCallError(
                "invalid_input",
                f"The OpenAI Agents SDK takes no {role} message without its tool call: "
                "send system, user and assistant messages.",
            )
        items.append({"role": role, "content": _text(message["content"])})
    return items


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
