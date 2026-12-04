# `ratel-ai-pydantic-ai`

Run a [Pydantic AI](https://ai.pydantic.dev) agent in a [Ratel](https://github.com/ratel-ai/ratel-sdk) sandbox. It exports three functions:

- `serve(agent, fakes=[...])` serves the agent on Ratel's run contract: the entry point of the agent's sandbox image;
- `with_ratel(agent)` is the same agent with its tools in its Ratel catalog, for production;
- `fake(tool, fn)` is the answer of one tool in mode `simulated`.

Every tool of the agent goes through Ratel: `tools=`, `@agent.tool`, toolsets and MCP servers, and the toolsets passed to a run. Inside a sandbox run, each call answers in the mode the run request sets: `simulated` from the fake (`no_fake` without one), `recorded` from the run's fixture (`no_fixture` without one), `live` from the real tool. Each call goes in the run response with its mode, and the model sees the description the run sets for a tool.

## Install

```bash
pip install ratel-ai-pydantic-ai
```

It needs Python 3.11+, `ratel-ai` and `pydantic-ai` (or `pydantic-ai-slim`) 2.77 or later.

## Usage

```python
from pydantic_ai import Agent, RunContext
from ratel_ai_pydantic_ai import fake, serve


def lookup_order(order_id: str) -> dict[str, str]:
    """Find an order by its id."""
    ...


async def refund_order(ctx: RunContext[Deps], order_id: str, reason: str) -> dict[str, str]:
    """Refund an order."""
    ...


agent = Agent("openai:gpt-5-mini", name="support", deps_type=Deps, tools=[lookup_order])
agent.tool(refund_order)

if __name__ == "__main__":
    serve(
        agent,
        fakes=[
            fake(lookup_order, lambda order_id: {"order_id": order_id, "status": "shipped"}),
            fake(refund_order, {"status": "refunded"}),
            fake("create_issue", {"id": 1}),
        ],
        deps=lambda call: Deps(...),
    )
```

### `serve(agent, *, fakes=(), name=None, deps=None, **options)`

Each run calls `agent.run` with the run's input: the last user message is the prompt, and the messages before it are the message history. The input is `{"messages": [{"role", "content"}]}`, `{"message": "..."}` or a string; the roles are `system`, `user` and `assistant`. The run's output is the agent's output (a Pydantic model or a dataclass as JSON), and the run response has the run's token usage.

- `fakes`: the fakes for mode `simulated`, from `fake`.
- `name`: the agent's name in its catalog. Default: the agent's `name`.
- `deps`: a function of the run that returns the agent's deps. It gets the run's `params` and `run_id`.
- `options`: the options of `ratel_ai.serve.serve`: `port`, `host`, `secrets`.

### `with_ratel(agent, *, name=None)`

Returns the agent with its tools in its Ratel catalog. The catalog goes to Ratel at the agent's first run, whether or not the model calls a tool, and again when it changes, once telemetry is set up; creating the agent sends nothing. Outside a sandbox run, the tools run as before. The agent needs a name: `Agent(..., name=...)` or `name=`.

### `fake(tool, fn)`

- `fake(tool_function, fn)`: `fn` takes the tool's arguments as keyword arguments, without the `RunContext`, and returns the tool's result. For an async tool, `fn` may be sync or async. mypy checks the arguments and the result against the tool function.
- A value in place of `fn` is the answer of every call. `ratel_ai.serve.simulate()` asks Ratel for the answer.
- `fake(pydantic_ai_tool, fn)` takes a `pydantic_ai.Tool`, by its name.
- `fake("name", fn)` is by name, for a tool you do not hold, such as an MCP server's.

The name of a tool is the name the model sees. `ratel.yaml`, the run request and the fixtures use that name.

A function that your code calls on its own (not the model), such as loading the customer's profile before the prompt, takes the modes through `ratel_ai.serve.tool(name, execute, fake)`. The example wraps `load_policy` that way.

## Example

[`examples/support_agent.py`](examples/support_agent.py) is a support agent with two tools and one context function, served as a sandbox:

```bash
uv run python examples/support_agent.py
```

It uses Pydantic AI's `TestModel` unless `RATEL_EXAMPLE_MODEL` names another model.

## Develop

```bash
uv sync --python 3.11   # builds the SDK of this repository
uv run ruff check .
uv run mypy
uv run pytest
```

The tests drive agents with `FunctionModel` and `TestModel`, and start a local MCP server over stdio: they need no API key.
