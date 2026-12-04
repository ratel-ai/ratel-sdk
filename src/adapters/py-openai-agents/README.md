# `ratel-ai-openai-agents`

Run an [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) agent in a [Ratel](https://github.com/ratel-ai/ratel-sdk) sandbox. It exports three functions:

- `serve(agent, fakes=[...])` serves the agent on Ratel's run contract: the entry point of the agent's sandbox image;
- `with_ratel(agent)` is a clone of the agent with its tools in its Ratel catalog, for production;
- `fake(tool, fn)` is the answer of one tool in mode `simulated`.

The function tools of the agent go through Ratel: `@function_tool`, `FunctionTool`, an agent's `as_tool`, and the tools of its MCP servers (`mcp_servers=`). Inside a sandbox run, each call answers in the mode the run request sets: `simulated` from the fake (`no_fake` without one), `recorded` from the run's fixture (`no_fixture` without one), `live` from the real tool. Each call goes in the run response with its mode, and the model sees the description the run sets for a tool.

## Hosted tools

Hosted tools stay as they are: `WebSearchTool`, `FileSearchTool`, `CodeInterpreterTool`, `HostedMCPTool` and `ImageGenerationTool`. OpenAI runs them, so they have no mode. They are not in the agent's catalog or in the run response, and the model gets them as before, in every run. The same goes for the tools that the SDK runs on your machine without a function: `ComputerTool`, `ShellTool`, `LocalShellTool` and `ApplyPatchTool`. In a sandbox run they act for real, so leave them out of the agent you serve, or keep them to what is safe to run.

## Install

```bash
pip install ratel-ai-openai-agents
```

It needs Python 3.11+, `ratel-ai` and `openai-agents` 0.26.

## Usage

```python
from agents import Agent, RunContextWrapper, function_tool
from agents.mcp import MCPServerStdio
from ratel_ai_openai_agents import fake, serve


@function_tool
def lookup_order(order_id: str) -> dict[str, str]:
    """Find an order by its id."""
    ...


@function_tool
async def refund_order(ctx: RunContextWrapper[Shop], order_id: str, reason: str) -> dict[str, str]:
    """Refund an order."""
    ...


agent = Agent[Shop](
    name="support",
    model="gpt-5-mini",
    tools=[lookup_order, refund_order],
    mcp_servers=[MCPServerStdio(params={"command": "issues-mcp"}, name="issues")],
)

if __name__ == "__main__":
    serve(
        agent,
        fakes=[
            fake(lookup_order, lambda order_id: {"order_id": order_id, "status": "shipped"}),
            fake(refund_order, {"status": "refunded"}),
            fake("create_issue", {"id": 1}),
        ],
        context=lambda call: Shop(...),
    )
```

### `serve(agent, *, fakes=(), name=None, context=None, max_turns=None, **options)`

Each run calls `Runner.run` with the run's input as messages. The input is `{"messages": [{"role", "content"}]}`, `{"message": "..."}` or a string; the roles are `system`, `user` and `assistant`. The run's output is the agent's final output (a Pydantic model or a dataclass as JSON), and the run response has the run's token usage.

For each run, `serve` connects the agent's MCP servers that are not connected yet and closes them after the run, as `async with server:` would. Two runs at the same time take turns on one server.

- `fakes`: the fakes for mode `simulated`, from `fake`.
- `name`: the agent's name in its catalog. Default: the agent's `name`.
- `context`: a function of the run that returns the `context` of `Runner.run`. It gets the run's `params` and `run_id`.
- `max_turns`: the `max_turns` of `Runner.run`.
- `options`: the options of `ratel_ai.serve.serve`: `port`, `host`, `secrets`.

### `with_ratel(agent, *, name=None)`

Returns a clone of the agent (`agent.clone`) with its function tools and the tools of its MCP servers in its Ratel catalog. The agent you pass does not change. The catalog goes to Ratel at the agent's first run, whether or not the model calls a tool, and again when it changes, once telemetry is set up; creating the agent sends nothing. Outside a sandbox run, the tools run as before. The agents in `handoffs=` get the same, each with its own catalog, whether you list the agent or a `handoff(agent)`. A custom `Handoff` gets it for the agent it returns, when it hands off.

An agent used as a tool (`other_agent.as_tool(...)`) is one function tool: its fake answers for the whole agent. For the tools of that agent to follow the modes too, call `with_ratel(other_agent).as_tool(...)`.

The MCP servers of the clone are the agent's own servers behind a wrapper: connecting one connects the other.

```python
async with issues_server:
    result = await Runner.run(with_ratel(agent), "Where is order 42?", context=shop)
```

### `fake(tool, fn)`

- `fake(function_tool, fn)`: `fn` takes the tool's arguments as keyword arguments, without the run context, and returns the tool's result. It may be sync or async.
- A value in place of `fn` is the answer of every call. `ratel_ai.serve.simulate()` asks Ratel for the answer.
- `fake("name", fn)` is by name, for a tool you do not hold, such as an MCP server's.

The name of a tool is the name the model sees. `ratel.yaml`, the run request and the fixtures use that name. The fake of an MCP tool returns the tool's result as JSON; the model gets it as the text of an MCP result.

A function that your code calls on its own (not the model), such as loading the shop's refund policy for the instructions, takes the modes through `ratel_ai.serve.tool(name, execute, fake)`. The example wraps `load_policy` that way.

## Example

[`examples/support_agent.py`](examples/support_agent.py) is a support agent with two tools and one context function, served as a sandbox:

```bash
uv run python examples/support_agent.py
```

It uses a scripted model unless `RATEL_EXAMPLE_MODEL` names a model.

## Develop

```bash
uv sync --python 3.11   # builds the SDK of this repository
uv run ruff check .
uv run mypy
uv run pytest
```

The tests drive agents with the SDK's `ScriptedModel` and start a local MCP server over stdio: they need no API key.
