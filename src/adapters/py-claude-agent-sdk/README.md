# ratel-ai-claude-agent-sdk

The Claude Agent SDK adapter for Ratel's tools hook, for agents built on the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) for Python (`claude-agent-sdk`). It
makes the agent runnable as a Ratel sandbox: each eval run sets the mode of each tool
(`simulated`, `recorded` or `live`), and the agent's tools answer in that mode.

- `claude_agent_sdk()` is the adapter that `ratel_ai.tools.ratel_tools` takes for the tools of an
  in-process MCP server (`@tool` + `create_sdk_mcp_server`). You give the hook your tools as they
  are and get the same tools back: it declares them to Ratel and applies the modes to their calls.
- `ratel_hooks()` gives `ClaudeAgentOptions(hooks=...)` the hooks that apply the modes to the tools
  Claude Code runs itself: the built-in tools (`Bash`, `Read`, `WebFetch`...) and the tools of
  external MCP servers.

Outside a sandbox run, both leave the calls alone: the agent runs as before, in production too.
The TypeScript adapter, `@ratel-ai/claude-agent-sdk`, behaves the same.

## Install

```bash
pip install ratel-ai-claude-agent-sdk
```

## Use

```python
from claude_agent_sdk import ClaudeAgentOptions, ResultMessage, create_sdk_mcp_server, query, tool
from ratel_ai.serve import RunArgs, serve
from ratel_ai.tools import ratel_tools
from ratel_claude_agent_sdk import claude_agent_sdk, ratel_hooks


@tool("refund_order", "Refund a paid order in full.", {"order_id": str})
async def refund_order(args):
    return {"content": [{"type": "text", "text": await refund(args["order_id"])}]}


FAKES = {"refund_order": lambda order_id: {"order_id": order_id, "refunded": True}}


async def run(args: RunArgs):
    tools = ratel_tools([refund_order], claude_agent_sdk(), fakes=FAKES)
    options = ClaudeAgentOptions(
        mcp_servers={"shop": create_sdk_mcp_server("shop", tools=tools)},
        allowed_tools=["mcp__shop__refund_order"],
        hooks=ratel_hooks(),
    )
    reply = ""
    async for message in query(prompt=args.input["message"], options=options):
        if isinstance(message, ResultMessage):
            reply = message.result or ""
    return {"reply": reply}


serve(run)
```

Build the tools inside the function that `serve()` runs, as above: a run can then change the
description of a tool for that run only.

A full example is in [`examples/shop_agent.py`](examples/shop_agent.py).

## The tools of an in-process MCP server: `ratel_tools(tools, claude_agent_sdk())`

It returns a list of the same tools, ready for `create_sdk_mcp_server(tools=...)`. For each tool:

1. **Declares** its definition to Ratel: the name, the description and the JSON schema of its
   input, as the Claude Agent SDK sends it to the model. `declare=False` turns this off.
2. **Applies the mode** of the run to each call:
   - `simulated` answers from `fakes[name]`: a function called with the arguments of the tool by
     name, or a fixed value. With no fake, the model gets an error `no_fake` and the tool does
     not run.
   - `recorded` answers from the fixture of the run with the same name and arguments. With no
     fixture, the model gets an error `no_fixture`.
   - `live` runs the tool's handler.
3. **Applies the description** that a run request sets for the tool (`tools.<name>.description`).

A fake can answer with a tool result (`{"content": [...]}`), which goes to the model as it is, or
with any other value, which goes as text (JSON for a dict or a list). `simulate()` of
`ratel_ai.serve` makes a fake that asks Ratel's simulator.

The name of a tool is the name it was made with (`refund_order`): use it in `ratel.yaml`, the run
request and the fixtures. The model sees it as `mcp__shop__refund_order`.

## Built-in and external tools: `ratel_hooks(hooks=None, *, internal=INTERNAL_TOOLS)`

Claude Code runs its built-in tools and the tools of external MCP servers in its own process, so
no wrapper can answer them with a fake or a fixture. The `PreToolUse` hook of `ratel_hooks()`
decides each call instead:

| Mode the run sets | What happens | In the run response |
| --- | --- | --- |
| `live` | The call goes ahead (your permission settings still apply). | The call, with its real result (or `tool_failed`). |
| `simulated` (the default) or `recorded` | The hook denies the call and the model reads why. | The call, with the error `not_live` (or `no_fixture` in mode `recorded`). |

So a run lets a built-in tool act only when it sets that tool to `live`:

```json
{ "tools": { "refund_order": { "mode": "simulated" }, "Read": { "mode": "live" } } }
```

The name of such a tool is the name the model sees: `Bash`, `Read`, `mcp__github__create_issue`.

The hook leaves alone:

- the tools hooked with `ratel_tools(tools, claude_agent_sdk())`, which answer their own modes;
- the tools of `INTERNAL_TOOLS`, which act only inside the agent (`Agent`, `Task`, `TodoWrite`,
  `ToolSearch`, `EnterPlanMode`, `ExitPlanMode`, `Skill` and the task list tools). They always go
  ahead and are not in the run response. `internal=` replaces this list.

Your own hooks go in the first argument and are kept, after Ratel's:
`hooks=ratel_hooks({"PreToolUse": [HookMatcher(matcher="Bash", hooks=[my_check])]})`.

Outside a run, the hooks do nothing.

## Develop

```bash
cd src/adapters/py-claude-agent-sdk
uv sync --python 3.11
uv run ruff check .
uv run mypy
uv run pytest
```

The tests call the tool handlers and the hooks directly inside a real `serve()` run: they need no
API key. `tests/test_live_query.py` runs a real `query()` of the example through Claude Code, and
runs only when `ANTHROPIC_API_KEY` is set.
