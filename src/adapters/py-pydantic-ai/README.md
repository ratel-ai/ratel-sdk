# `ratel-ai-pydantic-ai`

The [Pydantic AI](https://ai.pydantic.dev) adapter for [Ratel](https://github.com/ratel-ai/ratel-sdk). It exports `pydantic_ai`, the mapping of Pydantic AI tools for the tools hook of `ratel-ai`: `ratel_tools(tools, pydantic_ai)` is the one call you add to an agent's tools. For each tool the hook:

1. declares the definition the model sees (name, description, JSON schema of the arguments) to Ratel: as `ratel.catalog.definition` log events when telemetry is set up, and in the `declaredTools` of each sandbox run response;
2. inside a sandbox run of `ratel_ai.serve.serve`, answers each call in the mode the run request sets: `simulated` from the fake (`no_fake` without one), `recorded` from the fixture of the run (`no_fixture` without one), `live` from the real function. Each call goes in the run response with its mode;
3. inside a run whose request sets a description for the tool, shows the model that description.

Outside a run, each tool runs as before.

## Install

```bash
pip install ratel-ai-pydantic-ai
```

It needs Python 3.10+, `ratel-ai` and `pydantic-ai` (or `pydantic-ai-slim`) 1.x.

## Usage

```python
from pydantic_ai import Agent, RunContext
from ratel_ai.serve import RunArgs, serve
from ratel_ai.tools import ratel_tools
from ratel_pydantic_ai import pydantic_ai


def lookup_order(order_id: str) -> dict:
    """Find an order by its id."""
    ...


async def refund_order(ctx: RunContext[Deps], order_id: str, reason: str) -> dict:
    """Refund an order."""
    ...


FAKES = {
    "lookup_order": lambda order_id: {"order_id": order_id, "status": "shipped"},
    "refund_order": {"status": "refunded"},
}


def create_agent(model: str) -> Agent[Deps, str]:
    tools = ratel_tools([lookup_order, refund_order], pydantic_ai, fakes=FAKES)
    return Agent(model, deps_type=Deps, tools=tools)


async def run(args: RunArgs) -> str:
    agent = create_agent("openai:gpt-5-mini")  # built inside each run
    return (await agent.run(args.input["message"], deps=Deps(...))).output


serve(run)
```

`ratel_tools(tools, pydantic_ai, ...)` (see the `ratel-ai` README for its options):

- `tools`: tool functions and `pydantic_ai.Tool` objects, the list `Agent(tools=...)` takes. The hook returns a list of the same kinds: a function stays a function, a `Tool` stays a `Tool`. Inside a run that sets a description for a tool function, that function comes back as a `Tool` with the description.
- The name of a tool is the name the model sees: the `Tool`'s `name`, else the function's `__name__`. `ratel.yaml`, the run request, the fixtures and the fakes use that name. A mapping of tools works too, when each key is the name of its tool.
- `fakes`: the answer of each tool in mode `simulated`, by name. A fake is a function called with the arguments of the tool as keyword arguments (no `RunContext`), a fixed answer, or `ratel_ai.serve.simulate()`.
- `declare=False` turns the declaration off.

The `pydantic_ai` name shadows the `pydantic_ai` package in a module that imports both. Import it under another name there: `from ratel_pydantic_ai import pydantic_ai as pydantic_ai_tools`. `PydanticAITools` is its class.

A tool that takes a `RunContext` gets it in mode `live` and outside a run. Build the agent inside each run, as the example does: the description a run sets reaches the model only through an agent built in that run.

A function that your code calls on its own (not the model), such as loading the customer's profile before the prompt, takes the modes through `ratel_ai.serve.tool(name, execute, fake)` instead. The example wraps `load_policy` that way.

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

The tests drive agents with `FunctionModel` and `TestModel`: they need no API key.
