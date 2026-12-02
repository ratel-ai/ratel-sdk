"""The Claude Agent SDK mapping of Ratel's tools hook, and the hooks for the built-in tools.

```python
from claude_agent_sdk import ClaudeAgentOptions, create_sdk_mcp_server, query
from ratel_ai.tools import ratel_tools
from ratel_claude_agent_sdk import claude_agent_sdk, ratel_hooks

tools = ratel_tools([lookup_order, refund_order], claude_agent_sdk(), fakes=FAKES)
shop = create_sdk_mcp_server("shop", tools=tools)
options = ClaudeAgentOptions(mcp_servers={"shop": shop}, hooks=ratel_hooks())
```

- `claude_agent_sdk()` is the adapter that `ratel_ai.tools.ratel_tools` takes for the tools of an
  in-process MCP server (each made with `@tool`). You give the hook your tools as they are and get
  the same tools back: it declares them to Ratel and applies the modes of each sandbox run to their
  calls.
- `ratel_hooks()` gives `ClaudeAgentOptions(hooks=...)` the hooks that apply the modes to the tools
  that Claude Code runs itself: the built-in tools (`Bash`, `Read`, `WebFetch`...) and the tools of
  external MCP servers. In a run, such a tool goes ahead only in mode `live`; in any other mode the
  `PreToolUse` hook denies the call and the model reads why.

Outside a run, both leave the calls alone.
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
from collections.abc import Awaitable, Callable, Iterable, Mapping
from typing import Any, cast

from claude_agent_sdk import HookMatcher, SdkMcpTool
from claude_agent_sdk.types import HookEvent
from ratel_ai.serve import ToolCallError, current_run, tool
from ratel_ai.tools import Modes, ToolFacts

__all__ = [
    "INTERNAL_TOOLS",
    "ClaudeAgentSdkAdapter",
    "claude_agent_sdk",
    "ratel_hooks",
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

# The names of the tools that the `claude_agent_sdk()` adapter read in this process: the PreToolUse
# hook leaves their calls to their own handlers.
_hooked_names: set[str] = set()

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
        _hooked_names.add(tool.name)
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

    def execute(self, tool: Any, args: dict[str, Any]) -> Any:
        """Run the tool's handler with its arguments, outside the framework (for tool discovery)."""
        return tool.handler(dict(args or {}))


_ADAPTER = ClaudeAgentSdkAdapter()


def claude_agent_sdk() -> ClaudeAgentSdkAdapter:
    """The Claude Agent SDK adapter: the second argument of `ratel_ai.tools.ratel_tools`.

    ```python
    tools = ratel_tools([lookup_order, refund_order], claude_agent_sdk(), fakes=FAKES)
    shop = create_sdk_mcp_server("shop", tools=tools)
    ```

    The name of a tool is the name it was made with (`refund_order`), not the name the model sees
    through the server (`mcp__shop__refund_order`).
    """
    return _ADAPTER


def ratel_hooks(
    hooks: Mapping[Any, Iterable[HookMatcher]] | None = None,
    *,
    internal: Iterable[str] = INTERNAL_TOOLS,
) -> dict[HookEvent, list[HookMatcher]]:
    """The hooks that apply the sandbox modes to the tools that Claude Code runs itself.

    Give them to `ClaudeAgentOptions(hooks=...)`. Inside a sandbox run of `serve()`, a built-in
    tool or a tool of an external MCP server goes ahead only when the run sets its mode to `live`.
    In any other mode (`simulated` is the default) the `PreToolUse` hook denies the call, and the
    model reads why: Claude Code runs these tools itself, so a hook cannot answer one with a fake
    or a fixture without running it. Each call goes in the run response with its mode: a live call
    with its result, a denied call with the error code `not_live`. The name of such a tool in the
    run request is the name the model sees (`Bash`, `mcp__github__create_issue`).

    The tools hooked with `ratel_tools(tools, claude_agent_sdk())` answer their own modes, and the
    tools of `internal` always go ahead, unrecorded. Outside a run, the hooks do nothing.

    Args:
        hooks: Your own hooks, by event. They are kept, after Ratel's.
        internal: The tools that always go ahead in a run, unrecorded. Default: `INTERNAL_TOOLS`.
    """
    passing = set(internal)
    pending: dict[str, asyncio.Future[Any]] = {}
    calls: set[asyncio.Task[Any]] = set()

    async def pre_tool_use(data: Any, tool_use_id: str | None, context: Any) -> dict[str, Any]:
        if data.get("hook_event_name") != "PreToolUse":
            return {}
        run = current_run()
        if run is None:
            return {}
        name = str(data.get("tool_name", ""))
        if name in passing or _is_in_process_hooked(name):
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


def _is_in_process_hooked(name: str) -> bool:
    """A tool of an in-process MCP server reaches the model as `mcp__<server>__<name>`."""
    if not name.startswith("mcp__"):
        return False
    _, sep, rest = name[len("mcp__") :].partition("__")
    return bool(sep) and rest in _hooked_names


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


def _forget_hooked_tools() -> None:
    """For tests: forget the hooked tool names."""
    _hooked_names.clear()
