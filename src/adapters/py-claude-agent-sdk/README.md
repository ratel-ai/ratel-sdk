# ratel-ai-claude-agent-sdk

Ratel for agents built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) for
Python (`claude-agent-sdk`). It makes the agent runnable as a Ratel sandbox: each eval run sets
the mode of each tool (`simulated`, `recorded` or `live`), and the agent's tools answer in that
mode.

- `serve(options, agent=..., fakes=[...])` serves the agent on Ratel's run contract. Each run
  calls `query(prompt=..., options=...)` with the run's input.
- `with_ratel(options, agent=...)` gives the agent's options the same tools and hooks for
  production. The tools go in the agent's Ratel catalog.
- `fake(tool, fn)` answers a tool of an in-process MCP server in mode `simulated`.
- `ratel_hooks()` and `INTERNAL_TOOLS` cover the tools that Claude Code runs itself: the built-in
  tools (`Bash`, `Read`, `WebFetch`...) and the tools of external MCP servers. These cannot be
  faked: in a run they go ahead in mode `live` and are denied in any other mode. `serve` and
  `with_ratel` add these hooks for you.

Outside a sandbox run, nothing changes: the agent runs as before. The TypeScript package,
`@ratel-ai/claude-agent-sdk`, has the same API.

## Install

```bash
pip install ratel-ai-claude-agent-sdk
```

## Use

The agent is its `ClaudeAgentOptions`. Its own tools are on an in-process MCP server:

```python
# shop_agent.py
from claude_agent_sdk import ClaudeAgentOptions, create_sdk_mcp_server, query, tool
from ratel_claude_agent_sdk import with_ratel


@tool("refund_order", "Refund a paid order in full.", {"order_id": str})
async def refund_order(args):
    return {"content": [{"type": "text", "text": await refund(args["order_id"])}]}


OPTIONS = ClaudeAgentOptions(
    mcp_servers={"shop": create_sdk_mcp_server("shop", tools=[refund_order])},
    allowed_tools=["mcp__shop__refund_order"],
)

# In production:
PRODUCTION = with_ratel(OPTIONS, agent="shop-support")
async for message in query(prompt=prompt, options=PRODUCTION):
    ...
```

The eval entry serves the same options, with a fake for each tool:

```python
# sandbox.py
from ratel_claude_agent_sdk import fake, serve
from shop_agent import OPTIONS, refund_order

serve(
    OPTIONS,
    agent="shop-support",
    fakes=[
        fake(refund_order, lambda order_id: {"content": [{"type": "text", "text": "refunded"}]}),
    ],
)
```

A full example is in [`examples/shop_agent.py`](examples/shop_agent.py) and
[`examples/sandbox.py`](examples/sandbox.py).

## `serve(options, *, agent=None, fakes=(), **serve_options)`

It serves `POST /ratel/run` until the process stops (see `ratel_ai.serve.serve`). For each run
it:

1. Turns the input into the prompt of `query()`. The input is `{"message": ...}`, a string, or
   `{"messages": [{"role", "content"}]}`. User messages make the prompt. System messages are
   added to `options.system_prompt`. An input with assistant or tool messages fails with the code
   `invalid_input`.
2. Wraps the tools of each in-process MCP server (`create_sdk_mcp_server`) for this run. The
   agent's own servers do not change.
3. Adds `ratel_hooks()` to `options.hooks`. Your own hooks stay, after Ratel's.
4. Sets `TRACEPARENT` in `options.env` when the run request carries a `traceparent`, so the spans
   of the `claude` process continue the run's trace.
5. Calls `query()` and answers with the result: its text, or its `structured_output` when
   `options.output_format` is set. The usage and the cost go in the run response. A result with
   an error (`error_max_turns`...) fails the run.

| Argument | What it does |
| --- | --- |
| `agent` | The agent's name in its Ratel catalog. |
| `fakes` | Fakes from `fake()`, for the tools in mode `simulated`. |
| `port`, `host`, `secrets`, `max_body_bytes` | As in `ratel_ai.serve.serve`. |

### The tools of in-process MCP servers

Each tool of an in-process server answers in the mode of the run:

- `simulated` answers from its fake. With no fake, the model gets an error `no_fake` and the
  handler does not run. In Ratel's run container (`RATEL_SECRET_NAMES` defined, also when
  empty, and `RATEL_BASE_URL` set), Ratel's simulator answers instead. A local run with
  `RATEL_BASE_URL` and `RATEL_API_KEY` set still gets `no_fake`.
- `recorded` answers from the fixture of the run with the same name and arguments. With no
  fixture, the model gets an error `no_fixture`.
- `live` runs the handler.

A run that sets a description for a tool (`tools.<name>.description`) gives the model that
description for that run. Each run response lists the tools in `declaredTools`.

A run names a tool by its bare name (`refund_order`), so two in-process servers with a tool of
the same name are refused: `serve` and `with_ratel` raise `TypeError`. Give each tool its own
name.

The name of a tool is the name it was made with (`refund_order`): use it in `ratel.yaml`, the run
request and the fixtures. The model sees it as `mcp__shop__refund_order`.

## `fake(tool, fn)`

- `fake(tool, fn)`: `tool` is a tool made with `@tool` of `claude_agent_sdk`. `fn` gets the tool's
  arguments by name and returns a tool result (`{"content": [...]}`), sync or async. A tool
  result in place of `fn` is the answer of every call.
- `fake("name", fn)`: by the tool's name.

`simulate()` of `ratel_ai.serve`, which asks Ratel's simulator, also fits as `fn`. A fake that
answers with a value that is not a tool result goes to the model as text (JSON for a dict or a
list).

## `with_ratel(options, *, agent)`

It returns a copy of the options, for `query()` in production:

- the tools of each in-process MCP server go in the agent's Ratel catalog at their first call,
  and again when the catalog changes;
- `ratel_hooks()` joins `options.hooks`.

Outside a sandbox run, every tool runs as before. `serve()` also takes these options: it starts
again from the options that `with_ratel` got, so each call is recorded once.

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

- the tools of the in-process MCP servers that `serve` and `with_ratel` wrap, which answer their
  own modes. They are matched by server key and tool name (`mcp__shop__search`): a tool of
  another server with the same tool name (`mcp__github__search`) still goes through the hook.
  `in_process=` lists them when you call `ratel_hooks()` yourself;
- the tools of `INTERNAL_TOOLS`, which act only inside the agent (`Agent`, `Task`, `TodoWrite`,
  `ToolSearch`, `EnterPlanMode`, `ExitPlanMode`, `Skill` and the task list tools). They always go
  ahead and are not in the run response. `internal=` replaces this list.

`serve` and `with_ratel` add these hooks. Use `ratel_hooks()` yourself only when you call
`query()` without them: `hooks=ratel_hooks({"PreToolUse": [HookMatcher(matcher="Bash",
hooks=[my_check])]})` keeps your own hooks, after Ratel's.

Outside a run, the hooks do nothing.

## Develop

```bash
cd src/adapters/py-claude-agent-sdk
uv sync --python 3.11
uv run ruff check .
uv run mypy
uv run pytest
```

The tests run `serve` with a scripted `query()`: it calls the tools through a real MCP client and
fires the hooks, as Claude Code does. They need no API key. `tests/test_live_query.py` runs a real
`query()` of the example through Claude Code, and runs only when `ANTHROPIC_API_KEY` is set.
