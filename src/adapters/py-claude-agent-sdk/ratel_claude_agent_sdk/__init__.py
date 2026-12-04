"""Ratel for agents on the Claude Agent SDK.

```python
from ratel_claude_agent_sdk import fake, serve

serve(options, agent="shop-support", fakes=[fake(refund_order, lambda order_id: ...)])
```

- `serve(options, agent=..., fakes=[...])` serves the agent on Ratel's run contract: each run
  calls `query()` with the agent's options, and the tools of its in-process MCP servers take the
  run's modes.
- `with_ratel(options, agent=...)` gives the agent's options the same tools and hooks for
  production: the tools go in the agent's catalog.
- `fake(tool, fn)` answers a tool of an in-process MCP server in mode `simulated`.
- `ratel_hooks()` applies the modes to the tools that Claude Code runs itself: the built-in tools
  (`Bash`, `Read`, `WebFetch`...) and the tools of external MCP servers. In a run, such a tool
  goes ahead only in mode `live`; in any other mode the `PreToolUse` hook denies the call and the
  model reads why. `serve` and `with_ratel` add it.

Outside a run, all of them leave the calls alone.
"""

from __future__ import annotations

import asyncio
import dataclasses
import inspect
import json
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable, Mapping, Sequence
from typing import Any, cast, overload

import claude_agent_sdk as _sdk
from claude_agent_sdk import (
    ClaudeAgentOptions,
    HookMatcher,
    ResultMessage,
    SdkMcpTool,
    create_sdk_mcp_server,
)
from claude_agent_sdk.types import HookEvent
from ratel_ai.serve import ToolCallError, current_run, record_usage, tool
from ratel_ai.tools import AgentCall, Modes, ToolFacts, ToolFake, ratel_tools, serve_agent
from ratel_ai.tools import fake as _fake_by_name

__all__ = [
    "INTERNAL_TOOLS",
    "fake",
    "ratel_hooks",
    "serve",
    "with_ratel",
]

#: The built-in tools that act only inside the agent (its plan, its to-do list, its subagents, the
#: search for deferred tools). In a run they always go ahead, and they are not in the run response.
#: The tools that a subagent calls still go through the hooks.
INTERNAL_TOOLS: tuple[str, ...] = (
    "Agent",
    "Task",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "TodoWrite",
    "ToolSearch",
    "EnterPlanMode",
    "ExitPlanMode",
    "Skill",
)

Handler = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


class ClaudeAgentSdkAdapter:
    """How the tools of an in-process MCP server map onto the hook.

    `read`, `wrap`, `describe` and `execute`: see `ratel_ai.tools.ToolsAdapter`.
    """

    def read(self, tool: Any, key: str | None) -> ToolFacts | None:
        """The name, description and JSON schema of an `SdkMcpTool`, or None for anything else."""
        if not isinstance(tool, SdkMcpTool):
            return None
        if key is not None and key != tool.name:
            raise ValueError(
                f"ratel: the key {key!r} is not the name of its tool, {tool.name!r}. "
                "The name of a tool is the name it was made with."
            )
        return ToolFacts(
            name=tool.name,
            description=tool.description or "",
            input_schema=_json_schema_of(tool),
        )

    def wrap(self, tool: Any, modes: Modes) -> Any:
        """A copy of the tool whose handler applies the modes.

        The modes see the arguments by name, as the run request, the fixtures and the fakes name
        them. A fake answers with a tool result (`{"content": [...]}`), which goes to the model as
        it is, or with any other value, which goes as text (JSON for a dict or a list). A call that
        the run refuses (`no_fake`, `no_fixture`) answers the model with an error result.
        """
        handler: Handler = tool.handler

        async def execute(**arguments: Any) -> Any:
            return await handler(arguments)

        moded = modes(execute)

        async def hooked(args: dict[str, Any]) -> dict[str, Any]:
            try:
                return _to_tool_result(await moded(**(args or {})))
            except ToolCallError as error:
                return {
                    "content": [{"type": "text", "text": f"{error.code}: {error}"}],
                    "is_error": True,
                }

        return dataclasses.replace(tool, handler=hooked)

    def describe(self, tool: Any, description: str) -> Any:
        """A copy of the tool with another description."""
        return dataclasses.replace(tool, description=description)


_ADAPTER = ClaudeAgentSdkAdapter()


def claude_agent_sdk() -> ClaudeAgentSdkAdapter:
    """The mapping of Claude Agent SDK tools for `ratel_ai.tools.ratel_tools`.

    `serve` and `with_ratel` give it the tools of each in-process MCP server. The name of a tool
    is the name it was made with (`refund_order`), not the name the model sees through the server
    (`mcp__shop__refund_order`).
    """
    return _ADAPTER


def ratel_hooks(
    hooks: Mapping[Any, Iterable[HookMatcher]] | None = None,
    *,
    internal: Iterable[str] = INTERNAL_TOOLS,
    in_process: Iterable[str] = (),
) -> dict[HookEvent, list[HookMatcher]]:
    """The hooks that apply the sandbox modes to the tools that Claude Code runs itself.

    Give them to `ClaudeAgentOptions(hooks=...)`. Inside a sandbox run of `serve()`, a built-in
    tool or a tool of an external MCP server goes ahead only when the run sets its mode to `live`.
    In any other mode (`simulated` is the default) the `PreToolUse` hook denies the call, and the
    model reads why: Claude Code runs these tools itself, so a hook cannot answer one with a fake
    or a fixture without running it. Each call goes in the run response with its mode: a live call
    with its result, a denied call with the error code `not_live`. The name of such a tool in the
    run request is the name the model sees (`Bash`, `mcp__github__create_issue`).

    The tools of the in-process MCP servers that `serve` and `with_ratel` wrap answer their own
    modes: they are matched by server key and tool name (`in_process`), so a tool of another
    server with the same tool name still goes through the hook. The tools of `internal` always
    go ahead, unrecorded. Outside a run, the hooks do nothing. `serve` and `with_ratel` add these
    hooks themselves.

    Args:
        hooks: Your own hooks, by event. They are kept, after Ratel's.
        internal: The tools that always go ahead in a run, unrecorded. Default: `INTERNAL_TOOLS`.
        in_process: The tools of in-process MCP servers that answer their own modes (wrapped
            with `ratel_tools(tools, claude_agent_sdk())`), by the name the model sees:
            `mcp__<server key>__<tool>`. `serve` and `with_ratel` set it from their own servers.
    """
    passing = set(internal) | set(in_process)
    pending: dict[str, asyncio.Future[Any]] = {}
    calls: set[asyncio.Task[Any]] = set()

    async def pre_tool_use(data: Any, tool_use_id: str | None, context: Any) -> dict[str, Any]:
        if data.get("hook_event_name") != "PreToolUse":
            return {}
        run = current_run()
        if run is None:
            return {}
        name = str(data.get("tool_name", ""))
        if name in passing:
            return {}
        use_id = str(data.get("tool_use_id") or tool_use_id or "")

        loop = asyncio.get_running_loop()
        decided: asyncio.Future[str] = loop.create_future()
        result: asyncio.Future[Any] = loop.create_future()

        async def execute(*_: Any, **__: Any) -> Any:
            decided.set_result("live")
            pending[use_id] = result
            return await result

        async def refuse(*_: Any, **__: Any) -> Any:
            decided.set_result("simulated")
            raise ToolCallError(
                "not_live",
                f"Claude Code runs the tool {name} itself, so it runs only in mode live.",
            )

        arguments = dict(data.get("tool_input") or {})
        task = asyncio.ensure_future(tool(name, execute, fake=refuse)(arguments))
        calls.add(task)

        def done(finished: asyncio.Task[Any]) -> None:
            calls.discard(finished)
            if not finished.cancelled():
                finished.exception()  # The record of the call is all we keep.
            if not decided.done():
                decided.set_result("recorded")

        task.add_done_callback(done)
        mode = await decided
        if mode == "live":
            return {}
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    f"The sandbox run {run.run_id} sets the tool {name} to mode {mode}. "
                    "This tool runs only in mode live, so it did not run. Go on without it."
                ),
            }
        }

    async def post_tool_use(data: Any, tool_use_id: str | None, context: Any) -> dict[str, Any]:
        future = pending.pop(str(data.get("tool_use_id") or tool_use_id or ""), None)
        if future is None or future.done():
            return {}
        event = data.get("hook_event_name")
        if event == "PostToolUse":
            future.set_result(data.get("tool_response"))
        elif event == "PostToolUseFailure":
            future.set_exception(RuntimeError(str(data.get("error", "the tool failed"))))
        # Let the call record its outcome before Claude Code goes on.
        await asyncio.sleep(0)
        return {}

    # Each is a HookCallback of claude_agent_sdk; its hook inputs are plain dicts at run time.
    ours: dict[str, Any] = {
        "PreToolUse": pre_tool_use,
        "PostToolUse": post_tool_use,
        "PostToolUseFailure": post_tool_use,
    }
    merged: dict[str, list[HookMatcher]] = {
        str(event): list(matchers) for event, matchers in (hooks or {}).items()
    }
    for event, callback in ours.items():
        merged[event] = [HookMatcher(hooks=[callback]), *merged.get(event, [])]
    return cast("dict[HookEvent, list[HookMatcher]]", merged)


# --- serve(options), with_ratel(options) and fake(tool, fn) ---------------------------------------

# The options that `with_ratel` got, on the options it returns: `serve` starts again from them.
_ORIGINAL = "__ratel_original_options__"

ToolResult = dict[str, Any]


@overload
def fake(
    tool: SdkMcpTool[Any],
    fn: Callable[..., Awaitable[ToolResult]] | Callable[..., ToolResult] | ToolResult,
) -> ToolFake: ...


@overload
def fake(tool: str, fn: Any) -> ToolFake: ...


def fake(tool: Any, fn: Any) -> ToolFake:
    """A fake for mode `simulated`, for the `fakes` of `serve`.

    - `fake(tool, fn)`: `tool` is a tool of an in-process MCP server, made with `@tool` of
      `claude_agent_sdk`. `fn` gets the tool's arguments by name and returns a tool result
      (`{"content": [...]}`), sync or async; a tool result in place of `fn` answers every call.
    - `fake("name", fn)`: by the tool's name.

    Fakes belong in the eval entry only, next to `serve`. The built-in tools of Claude Code and
    the tools of external MCP servers cannot be faked: see `ratel_hooks`.
    """
    if isinstance(tool, str):
        return _fake_by_name(tool, fn)
    if not isinstance(tool, SdkMcpTool):
        raise TypeError(
            "ratel: fake() takes a tool made with @tool of claude_agent_sdk, or a tool's name"
        )
    return ToolFake(tool=tool, fake=fn)


def serve(
    options: ClaudeAgentOptions,
    *,
    agent: str | None = None,
    fakes: Sequence[ToolFake] = (),
    **serve_options: Any,
) -> None:
    """Serve a Claude Agent SDK agent on Ratel's run contract, until the process stops.

    Each run calls `query(prompt=..., options=...)` with the run's input as the prompt, and
    answers with the result: its text, or its `structured_output` when `options.output_format`
    is set. The usage and cost of the result go in the run response.

    - The tools of each in-process MCP server (`create_sdk_mcp_server`) take the run's modes and
      descriptions, and go in the agent's catalog. `fakes` answer them in mode `simulated`.
    - The built-in tools and the tools of external MCP servers go through `ratel_hooks`: a run
      lets one act only in mode `live`.

    The input is `{"message": ...}`, `{"messages": [...]}` (user and system messages) or a
    string.

    Args:
        options: The options of the agent's `query()`.
        agent: The agent's name in its Ratel catalog.
        fakes: Fakes from `fake`, for the tools in mode `simulated`.
        serve_options: `port`, `host`, `secrets`, `max_body_bytes` of `ratel_ai.serve.serve`.
    """
    serve_agent(_runner(options, agent), fakes=fakes, **serve_options)


def with_ratel(options: ClaudeAgentOptions, *, agent: str) -> ClaudeAgentOptions:
    """The agent's options with Ratel, for production.

    The tools of each in-process MCP server go in the agent's catalog at their first call, and
    again when it changes, and `ratel_hooks` joins `options.hooks`. Outside a run, every tool
    runs as before. `serve` also takes the result: it starts again from the options given here,
    so each call is recorded once.
    """
    if not isinstance(agent, str) or not agent:
        raise TypeError('ratel: with_ratel needs the agent\'s name: agent="..."')
    base = _original(options)
    wrapped = _with_tools(base, agent)
    setattr(wrapped, _ORIGINAL, base)
    return wrapped


def _runner(
    options: ClaudeAgentOptions, agent: str | None
) -> Callable[[AgentCall], Awaitable[Any]]:
    """The function of one run: `serve` gives it to `serve_agent`."""
    base = _original(options)
    _refuse_same_names(base)

    async def run(call: AgentCall) -> Any:
        user, system = _user_and_system(call.messages)
        # The servers are built inside the run: the run's descriptions apply, and the run
        # response lists the tools.
        run_options = _with_trace(_with_system(_with_tools(base, agent), system), call)
        result: ResultMessage | None = None
        async for message in _sdk.query(prompt=_prompt_of(user), options=run_options):
            if isinstance(message, ResultMessage):
                result = message
        return _output_of(result, base.output_format is not None)

    return run


def _with_trace(options: ClaudeAgentOptions, call: AgentCall) -> ClaudeAgentOptions:
    """The run's trace for the `claude` process: its spans continue the run's trace."""
    if not call.traceparent:
        return options
    return dataclasses.replace(options, env={**options.env, "TRACEPARENT": call.traceparent})


def _original(options: ClaudeAgentOptions) -> ClaudeAgentOptions:
    return cast("ClaudeAgentOptions", getattr(options, _ORIGINAL, options))


def _with_tools(options: ClaudeAgentOptions, agent: str | None) -> ClaudeAgentOptions:
    """A copy of the options: each in-process server wrapped, and Ratel's hooks."""
    _refuse_same_names(options)
    servers: Any = options.mcp_servers
    # The tools that answer their own modes, by the name the model sees: mcp__<key>__<tool>.
    in_process: list[str] = []
    if isinstance(servers, Mapping):
        wrapped_servers: dict[str, Any] = {}
        for key, server in servers.items():
            if server.get("type") != "sdk":
                wrapped_servers[key] = server
                continue
            wrapped_servers[key], names = _wrap_server(server, agent)
            in_process.extend(f"mcp__{key}__{name}" for name in names)
        servers = wrapped_servers
    hooks = ratel_hooks(options.hooks, in_process=in_process)
    return dataclasses.replace(options, mcp_servers=servers, hooks=cast("Any", hooks))


def _refuse_same_names(options: ClaudeAgentOptions) -> None:
    """Refuse two in-process servers with a tool of the same name.

    A run names a tool by its bare name: the two tools would share one mode, one fake and one
    catalog entry.
    """
    servers: Any = options.mcp_servers
    if not isinstance(servers, Mapping):
        return
    owner: dict[str, str] = {}
    for key, server in servers.items():
        if server.get("type") != "sdk":
            continue
        for sdk_tool in _tools_of(server["instance"]) or []:
            first = owner.setdefault(sdk_tool.name, key)
            if first != key:
                raise TypeError(
                    f"ratel: the tool {sdk_tool.name} is on the in-process MCP servers {first} and "
                    f"{key}. A run sets a tool's mode by its name, so give each tool its own name."
                )


def _wrap_server(server: Any, agent: str | None) -> tuple[Any, list[str]]:
    """An in-process server built again from its tools, wrapped, and the names of its tools.

    `create_sdk_mcp_server` keeps only an MCP server whose handlers hold the tools: they are read
    from there. The agent's own server is never changed.
    """
    instance = server["instance"]
    tools = _tools_of(instance)
    if tools is None:
        raise TypeError(
            f"ratel: cannot read the tools of the in-process MCP server {server.get('name')}: "
            "this version of claude-agent-sdk is not supported"
        )
    wrapped = ratel_tools(tools, _ADAPTER, agent=agent)
    rebuilt = create_sdk_mcp_server(
        name=getattr(instance, "name", None) or server["name"],
        version=getattr(instance, "version", None) or "1.0.0",
        tools=wrapped,
    )
    return {**server, "instance": rebuilt["instance"]}, [t.name for t in tools]


def _tools_of(instance: Any) -> list[SdkMcpTool[Any]] | None:
    """The tools of a server of `create_sdk_mcp_server`, from the closures of its handlers."""
    seen: set[int] = set()
    stack: list[tuple[Any, int]] = [(instance, 0)]
    while stack:
        item, depth = stack.pop()
        if id(item) in seen or depth > 8:
            continue
        seen.add(id(item))
        if isinstance(item, dict):
            values = list(item.values())
            if values and all(isinstance(value, SdkMcpTool) for value in values):
                return values
            stack.extend((value, depth + 1) for value in values)
        elif inspect.isfunction(item) or inspect.ismethod(item):
            function = getattr(item, "__func__", item)
            cells = zip(function.__code__.co_freevars, function.__closure__ or (), strict=False)
            for name, cell in cells:
                try:
                    value = cell.cell_contents
                except ValueError:
                    continue
                if name == "tools_by_name" and isinstance(value, dict):
                    return list(value.values())
                stack.append((value, depth + 1))
        elif type(item).__module__.split(".")[0] in ("mcp", "claude_agent_sdk"):
            stack.extend((value, depth + 1) for value in _attributes(item))
    return None


def _attributes(item: Any) -> list[Any]:
    """The attribute values of an object, with `__dict__` or with `__slots__`."""
    values = list(getattr(item, "__dict__", {}).values())
    for klass in type(item).__mro__:
        slots = getattr(klass, "__slots__", ())
        for name in (slots,) if isinstance(slots, str) else slots:
            if hasattr(item, name):
                values.append(getattr(item, name))
    return values


def _user_and_system(messages: list[dict[str, Any]]) -> tuple[list[Any], list[str]]:
    user: list[Any] = []
    system: list[str] = []
    for message in messages:
        role, content = message["role"], message["content"]
        if role == "user":
            user.append(content)
        elif role == "system":
            system.append(content if isinstance(content, str) else json.dumps(content))
        else:
            raise ToolCallError(
                "invalid_input",
                "The Claude Agent SDK takes user and system messages: "
                "the input cannot carry assistant or tool messages.",
            )
    if not user:
        raise ToolCallError("invalid_input", "The input needs at least one user message.")
    return user, system


def _prompt_of(user: list[Any]) -> str | AsyncIterator[dict[str, Any]]:
    """One string when the user messages are text, else one message each."""
    if all(isinstance(content, str) for content in user):
        return "\n\n".join(user)

    async def messages() -> AsyncIterator[dict[str, Any]]:
        for content in user:
            yield {
                "type": "user",
                "message": {"role": "user", "content": content},
                "parent_tool_use_id": None,
                "session_id": "default",
            }

    return messages()


def _with_system(options: ClaudeAgentOptions, system: list[str]) -> ClaudeAgentOptions:
    """The run's system messages join the agent's system prompt."""
    if not system:
        return options
    added = "\n\n".join(system)
    current: Any = options.system_prompt
    if current is None:
        prompt: Any = added
    elif isinstance(current, str):
        prompt = f"{current}\n\n{added}"
    elif current.get("type") == "preset":
        append = current.get("append")
        prompt = {**current, "append": f"{append}\n\n{added}" if append else added}
    elif current.get("type") == "custom":
        custom = current.get("prompt")
        joined = [*custom, added] if isinstance(custom, list) else f"{custom}\n\n{added}"
        prompt = {**current, "prompt": joined}
    else:
        raise ToolCallError(
            "invalid_input",
            "The input's system messages cannot join a system prompt read from a file.",
        )
    return dataclasses.replace(options, system_prompt=prompt)


def _output_of(result: ResultMessage | None, structured: bool) -> Any:
    """The output of a run, and its usage into the run response."""
    if result is None:
        raise RuntimeError("ratel: query() ended without a result")
    usage = result.usage or {}
    record_usage(
        input_tokens=usage.get("input_tokens"),
        output_tokens=usage.get("output_tokens"),
        cost_usd=result.total_cost_usd,
    )
    if result.subtype != "success" or result.is_error:
        errors = "; ".join(result.errors or [])
        raise RuntimeError(
            f"ratel: query() ended with {result.subtype}" + (f": {errors}" if errors else "")
        )
    return result.structured_output if structured else result.result


def _json_schema_of(tool: SdkMcpTool[Any]) -> Any:
    try:
        from claude_agent_sdk import _build_input_schema

        return _build_input_schema(tool)
    except Exception:
        schema = tool.input_schema
        return schema if isinstance(schema, dict) else None


def _to_tool_result(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("content"), list):
        return value
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    return {"content": [{"type": "text", "text": text}]}
