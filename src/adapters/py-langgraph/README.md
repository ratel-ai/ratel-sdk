# `ratel-ai-langgraph`

Run a [LangGraph](https://langchain-ai.github.io/langgraph/) agent in a [Ratel](https://github.com/ratel-ai/ratel-sdk) sandbox. It exports three functions:

- `serve(graph, fakes=[...])` serves the graph on Ratel's run contract: the entry point of the agent's sandbox image;
- `with_ratel(tools, agent=...)` wraps the agent's tools, the list you pass to `bind_tools` and `ToolNode`, and puts them in the agent's Ratel catalog;
- `fake(tool, fn)` is the answer of one tool in mode `simulated`.

The tools can be `@tool` functions, `StructuredTool`s, any other LangChain `BaseTool`, plain functions, and MCP tools from [`langchain-mcp-adapters`](https://github.com/langchain-ai/langchain-mcp-adapters). Inside a sandbox run, each call answers in the mode the run request sets: `simulated` from the fake (`no_fake` without one), `recorded` from the run's fixture (`no_fixture` without one), `live` from the real tool. Each call goes in the run response with its mode and the arguments the model sent. Outside a sandbox run, the tools run as before.

## Install

```bash
pip install ratel-ai-langgraph
```

It needs Python 3.11+, `ratel-ai`, `langchain-core` 1.x and `langgraph` 1.x.

## Usage

```python
# agent.py: the graph, as before, with its tools wrapped
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent
from ratel_ai_langgraph import with_ratel


@tool
def lookup_order(order_id: str) -> dict:
    """Find an order by its id."""
    ...


@tool
async def refund_order(order_id: str, reason: str, config: RunnableConfig) -> dict:
    """Refund an order."""
    ...


async def build_graph():
    github = await MultiServerMCPClient({"github": {...}}).get_tools()
    tools = with_ratel([lookup_order, refund_order, *github], agent="support")
    return create_react_agent(ChatOpenAI(model="gpt-5-mini"), tools)
```

```python
# ratel_entry.py: the entry point of the sandbox image
from ratel_ai_langgraph import fake, serve

from agent import build_graph, lookup_order, refund_order

serve(
    build_graph,
    fakes=[
        fake(lookup_order, lambda order_id: {"order_id": order_id, "status": "shipped"}),
        fake(refund_order, {"status": "refunded"}),
        fake("create_issue", {"id": 1}),
    ],
)
```

A graph you build yourself takes the same list: `model.bind_tools(tools)` and `ToolNode(tools)`.

### `serve(graph, *, fakes=(), agent=None, config=None, **options)`

Each run invokes the graph with `{"messages": [...]}`: the run's input as LangChain messages. The input is `{"messages": [{"role", "content"}]}`, `{"message": "..."}` or a string; the roles are `system`, `user` and `assistant`. The run's output is the graph's `structured_response` when it has one (as JSON), else the text of the last AI message. The run response has the token usage of the run's AI messages.

- `graph`: the compiled graph, or a function (sync or async) that builds it. `serve` calls the function in each run. A run can set the description of a tool, which the model must see: that works only when the graph and its `with_ratel` list are built in the run, so give a function. With a compiled graph, such a run fails with `override_unsupported`.
- `fakes`: the fakes for mode `simulated`, from `fake`.
- `agent`: the catalog that each run declares, when the process has more than one agent. Default: every list of `with_ratel` made before the run.
- `config`: a function of the run (`call.params`, `call.run_id`) that returns the graph's `RunnableConfig`. Default: `{"configurable": {"thread_id": run_id, **params}}`, so a tool reads the run's `params` from its `config`.
- `options`: the options of `ratel_ai.serve.serve`: `port`, `host`, `secrets`.

A tool that fails with `no_fake` or `no_fixture` fails the run, also when the `ToolNode` handles tool errors.

### `with_ratel(tools, *, agent)`

Returns the tools wrapped, in the same order, as LangChain tools: pass that list to `bind_tools` and `ToolNode` (or `create_react_agent`). Each keeps its name, description, argument schema and `response_format`. The arguments that LangGraph injects, such as an `InjectedState` argument or the `RunnableConfig`, still reach the tool, and stay out of the fakes, the fixtures and the run response.

The tools are the agent's catalog, named `agent`. The catalog goes to Ratel at the first call of one of its tools and again when it changes, once telemetry is set up; wrapping the tools sends nothing.

### `fake(tool, fn)`

- `fake(tool, fn)`: `fn` takes the arguments the model sends, as keyword arguments, and returns the tool's result. For an async tool, `fn` may be sync or async. LangChain tools keep no types, so the fake is not type-checked.
- A value in place of `fn` is the answer of every call. `ratel_ai.serve.simulate()` asks Ratel for the answer.
- `tool` is a LangChain tool, the function it was made from, or the tool's name (`fake("create_issue", ...)`, for an MCP tool).
- For an MCP tool, the fake answers the tool's content; the artifact is `None`.

The name of a tool is the name the model sees. `ratel.yaml`, the run request and the fixtures use that name.

A function that your code calls on its own (not the model), such as loading the customer's profile before the prompt, takes the modes through `ratel_ai.serve.tool(name, execute, fake)`. The example wraps `load_policy` that way.

## Example

[`examples/support_agent.py`](examples/support_agent.py) is a support agent on `create_react_agent` with two tools and one context function, served as a sandbox:

```bash
uv run python examples/support_agent.py
```

It uses a scripted model, so it needs no API key.

## Develop

```bash
uv sync --python 3.11   # builds the SDK of this repository
uv run ruff check .
uv run mypy
uv run pytest
```

The tests drive `create_react_agent` with a scripted chat model and start a local MCP server over stdio: they need no API key.
