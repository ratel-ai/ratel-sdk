"""Ratel for LangGraph: `serve(graph)`, `with_ratel(tools, agent=...)` and `fake(tool, fn)`.

```python
from ratel_ai_langgraph import fake, serve, with_ratel

tools = with_ratel([lookup_order, refund_order], agent="support")
graph = create_react_agent(model, tools)

serve(graph, fakes=[fake(refund_order, lambda order_id: {"status": "refunded"})])
```

`with_ratel(tools, agent=...)` wraps the list of LangChain tools that the code passes to
`bind_tools` and `ToolNode` (or `create_react_agent`), MCP tools from `langchain-mcp-adapters`
included. Inside a sandbox run, each call answers in the mode the run request sets; outside one,
the tools run as before. The tools are the agent's catalog: it goes to Ratel at the first call of
one of them and again when it changes.

`serve(graph)` answers Ratel's run contract with the graph: each run invokes it with the run's
messages as its `messages`.
"""

from __future__ import annotations

import contextvars
import dataclasses
import inspect
import json
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any

from langchain_core.callbacks import AsyncCallbackManagerForToolRun, CallbackManagerForToolRun
from langchain_core.messages import AIMessage, AnyMessage, HumanMessage, SystemMessage
from langchain_core.runnables import Runnable, RunnableConfig
from langchain_core.tools import BaseTool
from langchain_core.tools import tool as as_tool
from langchain_core.tools.base import _get_runnable_config_param
from langchain_core.utils.function_calling import convert_to_openai_tool
from pydantic import BaseModel, PrivateAttr
from ratel_ai import serve as ratel_serve
from ratel_ai.serve import RunArgs, RunFn, ToolCallError, ToolFake, current_run, record_usage
from ratel_ai.tools import AgentCall, Modes, ToolFacts, agent_run, ratel_tools, send_agent_catalog

__all__ = ["fake", "serve", "with_ratel"]

#: A compiled graph, or a function that builds one (sync or async) in each run.
Graph = Runnable[Any, Any] | Callable[[], Any]


# --- fake ---------------------------------------------------------------------------------------


def fake(tool: BaseTool | Callable[..., Any] | str, fn: Any) -> ToolFake:
    """The fake of one tool in mode `simulated`, for the `fakes` of `serve`.

    `fn` takes the arguments the model sends, as keyword arguments (without the arguments that
    LangGraph injects, such as the state or the `RunnableConfig`), and returns the tool's result.
    A value in place of `fn` is the answer of every call; `ratel_ai.serve.simulate()` asks Ratel.
    The fake is not checked against the tool: a LangChain tool keeps no types.

    Args:
        tool: The LangChain tool (`@tool`, `StructuredTool`, an MCP tool), the function it was
            made from, or the tool's name.
        fn: The fake.
    """
    if isinstance(tool, str):
        name = tool
    elif isinstance(tool, BaseTool):
        name = tool.name
    elif callable(tool) and isinstance(getattr(tool, "__name__", None), str):
        name = tool.__name__
    else:
        raise TypeError("ratel: fake() takes a LangChain tool, a tool function or a tool's name")
    return ToolFake(tool=name, fake=fn)


# --- with_ratel ---------------------------------------------------------------------------------


@dataclasses.dataclass
class _Call:
    """What one call carries past the modes: the modes see the model's arguments only."""

    args: tuple[Any, ...]
    injected: dict[str, Any]
    config: RunnableConfig
    run_manager: Any
    artifact: Any = None


_current_call: contextvars.ContextVar[_Call] = contextvars.ContextVar("ratel_ai_langgraph_call")

# The failures of the run in progress that must fail the run: a ToolNode that handles tool
# errors would otherwise turn `no_fake` into a message to the model.
_run_failures: contextvars.ContextVar[list[ToolCallError] | None] = contextvars.ContextVar(
    "ratel_ai_langgraph_failures", default=None
)

# The tools that `with_ratel` wrapped outside a run, by agent and name: `serve` declares them in
# each run, and refuses a run that sets a description they cannot take.
_catalogs: dict[str, dict[str, ToolFacts]] = {}


class _RatelTool(BaseTool):
    """A LangChain tool whose calls go through the modes of each run."""

    wrapped: BaseTool
    _sync: Callable[..., Any] | None = PrivateAttr(default=None)
    _async: Callable[..., Awaitable[Any]] | None = PrivateAttr(default=None)
    _model_args: frozenset[str] = PrivateAttr(default=frozenset())

    def _to_args_and_kwargs(
        self, tool_input: str | dict[str, Any], tool_call_id: str | None
    ) -> tuple[tuple[Any, ...], dict[str, Any]]:
        args, kwargs = self.wrapped._to_args_and_kwargs(tool_input, tool_call_id)
        if isinstance(tool_input, dict):
            # LangChain fills in the defaults: leave them out, as the model did, so the recorded
            # arguments match the fixtures. The function's own defaults still apply.
            kwargs = {
                key: value
                for key, value in kwargs.items()
                if key in tool_input or key not in self._model_args
            }
        return args, kwargs

    def _run(
        self,
        *args: Any,
        config: RunnableConfig,
        run_manager: CallbackManagerForToolRun | None = None,
        **kwargs: Any,
    ) -> Any:
        assert self._sync is not None
        model_args, call = self._split(args, kwargs, config, run_manager)
        token = _current_call.set(call)
        try:
            result = self._sync(**model_args)
        except ToolCallError as error:
            _keep_failure(error)
            raise
        finally:
            _current_call.reset(token)
        return self._output(result, call)

    async def _arun(
        self,
        *args: Any,
        config: RunnableConfig,
        run_manager: AsyncCallbackManagerForToolRun | None = None,
        **kwargs: Any,
    ) -> Any:
        assert self._async is not None
        model_args, call = self._split(args, kwargs, config, run_manager)
        token = _current_call.set(call)
        try:
            result = await self._async(**model_args)
        except ToolCallError as error:
            _keep_failure(error)
            raise
        finally:
            _current_call.reset(token)
        return self._output(result, call)

    def _split(
        self, args: tuple[Any, ...], kwargs: dict[str, Any], config: RunnableConfig, manager: Any
    ) -> tuple[dict[str, Any], _Call]:
        model_args = {key: value for key, value in kwargs.items() if key in self._model_args}
        injected = {key: value for key, value in kwargs.items() if key not in self._model_args}
        return model_args, _Call(args, injected, config, manager)

    def _output(self, result: Any, call: _Call) -> Any:
        if self.response_format == "content_and_artifact":
            return (result, call.artifact)
        return result


def _keep_failure(error: ToolCallError) -> None:
    failures = _run_failures.get()
    if failures is not None and error.code != "tool_failed":
        failures.append(error)


def _model_args_of(tool: BaseTool) -> frozenset[str]:
    """The names of the arguments the model sends: the tool's call schema."""
    schema = tool.tool_call_schema
    if isinstance(schema, dict):
        return frozenset((schema.get("properties") or {}).keys())
    if isinstance(schema, type) and issubclass(schema, BaseModel):
        return frozenset(schema.model_fields)
    return frozenset()


def _with_runtime(method: Callable[..., Any], call: _Call, kwargs: dict[str, Any]) -> Any:
    """Call the wrapped tool's `_run` or `_arun` as `BaseTool.run` does."""
    params = inspect.signature(method).parameters
    if "run_manager" in params:
        kwargs["run_manager"] = call.run_manager
    config_param = _get_runnable_config_param(method)
    if config_param:
        kwargs[config_param] = call.config
    return method(*call.args, **kwargs)


class _LangChainTools:
    """How LangChain tools map onto the core's `ratel_tools`."""

    def __init__(self) -> None:
        self.facts: list[ToolFacts] = []

    def read(self, tool: BaseTool, key: str | None) -> ToolFacts:
        """The name, description and argument schema that the model sees."""
        function = convert_to_openai_tool(tool)["function"]
        facts = ToolFacts(
            name=tool.name,
            description=tool.description or "",
            input_schema=function.get("parameters") or {"type": "object", "properties": {}},
        )
        self.facts.append(facts)
        return facts

    def wrap(self, tool: BaseTool, modes: Modes) -> BaseTool:
        """A tool that calls `tool` through the modes."""
        content_and_artifact = tool.response_format == "content_and_artifact"

        def content(result: Any) -> Any:
            if content_and_artifact and isinstance(result, tuple) and len(result) == 2:
                _current_call.get().artifact = result[1]
                return result[0]
            return result

        def execute_sync(**model_args: Any) -> Any:
            call = _current_call.get()
            return content(_with_runtime(tool._run, call, {**model_args, **call.injected}))

        async def execute_async(**model_args: Any) -> Any:
            call = _current_call.get()
            return content(await _with_runtime(tool._arun, call, {**model_args, **call.injected}))

        fields = {name: getattr(tool, name) for name in BaseTool.model_fields}
        if fields.get("args_schema") is None:
            fields["args_schema"] = tool.get_input_schema()
        hooked = _RatelTool(wrapped=tool, **fields)
        hooked._sync = modes(execute_sync)
        hooked._async = modes(execute_async)
        hooked._model_args = _model_args_of(tool)
        return hooked

    def describe(self, tool: BaseTool, description: str) -> BaseTool:
        """A copy of the tool with the description the run sets."""
        return tool.model_copy(update={"description": description})


def with_ratel(tools: Sequence[BaseTool | Callable[..., Any]], *, agent: str) -> list[BaseTool]:
    """The tools of an agent on Ratel: pass the list it returns to `bind_tools` and `ToolNode`.

    Each tool is a LangChain tool (`@tool`, `StructuredTool`, a `langchain-mcp-adapters` tool) or
    a function, which becomes one with `langchain_core.tools.tool`. Inside a sandbox run, each
    call answers in the run's mode; outside one, the tools run as before. The tools are the
    agent's catalog: it goes to Ratel at the first call of one of them and again when it changes,
    never at import.

    A run that sets a tool's description needs the graph built inside the run: give `serve` a
    function that builds the graph and calls `with_ratel` there.

    Args:
        tools: The agent's tools: the list the code passes to `bind_tools` and `ToolNode`.
        agent: The agent's name in its catalog.
    """
    if not isinstance(agent, str) or not agent:
        raise TypeError("ratel: with_ratel needs the agent's name: with_ratel(tools, agent=...)")
    langchain_tools: list[BaseTool] = []
    for item in tools:
        if isinstance(item, BaseTool):
            langchain_tools.append(item)
        elif callable(item):
            langchain_tools.append(as_tool(item))
        else:
            raise TypeError(
                f"ratel: with_ratel takes LangChain tools and functions, not {type(item).__name__}"
            )
    adapter = _LangChainTools()
    hooked: list[BaseTool] = ratel_tools(langchain_tools, adapter, agent=agent)
    if current_run() is None:
        catalog = _catalogs.setdefault(agent, {})
        for facts in adapter.facts:
            catalog[facts.name] = facts
    return hooked


# --- serve --------------------------------------------------------------------------------------


def serve(
    graph: Graph,
    *,
    fakes: Sequence[ToolFake] = (),
    agent: str | None = None,
    config: Callable[[AgentCall], RunnableConfig] | None = None,
    **options: Any,
) -> None:
    """Serve a LangGraph graph on Ratel's run contract: the entry point of the agent's image.

    Each run invokes the graph with `{"messages": [...]}`, the run's input as LangChain messages.
    The output is the graph's `structured_response` when it has one, else the text of its last
    AI message. The usage of the AI messages of the run goes in the run response.

    Args:
        graph: The compiled graph, or a function (sync or async) that builds it in each run. Only
            a graph built in the run, from tools wrapped in the run, takes the descriptions a run
            sets.
        fakes: The fakes for mode `simulated`, from `fake`.
        agent: The catalog that each run declares, for a process with more than one agent.
            Default: every catalog of `with_ratel`.
        config: A function of the run (`call.params`, `call.run_id`) that returns the graph's
            `RunnableConfig`. Default: `{"configurable": {"thread_id": run_id, **params}}`.
        **options: The options of `ratel_ai.serve.serve`: `port`, `host`, `secrets`.
    """
    ratel_serve.serve(run_function(graph, fakes=fakes, agent=agent, config=config), **options)


def run_function(
    graph: Graph,
    *,
    fakes: Sequence[ToolFake] = (),
    agent: str | None = None,
    config: Callable[[AgentCall], RunnableConfig] | None = None,
) -> RunFn:
    """The run function that `serve` serves, for `ratel_ai.serve.start_server` in tests."""
    inner = agent_run(_runner(graph, agent=agent, config=config), fakes=fakes)

    def run(args: RunArgs) -> Any:
        _refuse_descriptions(args.tools, agent)
        _declare_catalogs(agent)
        return inner(args)

    return run


def _wrapped_outside(agent: str | None) -> dict[str, dict[str, ToolFacts]]:
    if agent is None:
        return _catalogs
    return {agent: _catalogs[agent]} if agent in _catalogs else {}


def _refuse_descriptions(settings: Mapping[str, Any], agent: str | None) -> None:
    """Fail a run that sets a description the model cannot see: a tool bound before the run."""
    for catalog in _wrapped_outside(agent).values():
        for name, facts in catalog.items():
            setting = settings.get(name)
            description = setting.get("description") if isinstance(setting, dict) else None
            if isinstance(description, str) and description != facts.description:
                raise ToolCallError(
                    "override_unsupported",
                    f"The run sets a description for the tool {name}, and its graph was built "
                    "before the run. Give serve() a function that builds the graph and calls "
                    "with_ratel() inside it.",
                )


def _declare_catalogs(agent: str | None) -> None:
    for name, catalog in _wrapped_outside(agent).items():
        send_agent_catalog(name, list(catalog.values()))


def _runner(
    graph: Graph, *, agent: str | None, config: Callable[[AgentCall], RunnableConfig] | None
) -> Callable[[AgentCall], Awaitable[Any]]:
    async def run(call: AgentCall) -> Any:
        messages = _messages(call.messages)
        run_config: RunnableConfig = (
            config(call)
            if config is not None
            else {"configurable": {"thread_id": call.run_id, **call.params}}
        )
        failures: list[ToolCallError] = []
        token = _run_failures.set(failures)
        try:
            compiled = await _compiled(graph)
            result = await compiled.ainvoke({"messages": messages}, run_config)
        finally:
            _run_failures.reset(token)
        if failures:
            raise failures[0]
        produced = _produced(result, len(messages))
        _record_usage(produced)
        return _output(result, produced)

    return run


async def _compiled(graph: Graph) -> Runnable[Any, Any]:
    if isinstance(graph, Runnable):
        return graph
    built = graph()
    if inspect.isawaitable(built):
        built = await built
    if not isinstance(built, Runnable):
        raise TypeError("ratel: the graph function of serve() must return a compiled graph")
    return built


def _messages(messages: list[dict[str, Any]]) -> list[AnyMessage]:
    """The run's messages as LangChain messages."""
    result: list[AnyMessage] = []
    for message in messages:
        role, content = message["role"], message["content"]
        if not isinstance(content, str | list):
            raise ToolCallError(
                "invalid_input", "A message's content must be text, or a list of content parts."
            )
        if role == "user":
            result.append(HumanMessage(content=content))
        elif role == "system":
            result.append(SystemMessage(content=content))
        elif role == "assistant":
            result.append(AIMessage(content=content))
        else:
            raise ToolCallError(
                "invalid_input",
                f"LangGraph takes no {role} message without its tool call: "
                "send system, user and assistant messages.",
            )
    return result


def _produced(result: Any, sent: int) -> list[Any]:
    """The messages the graph added in this run."""
    if isinstance(result, Mapping) and isinstance(result.get("messages"), list):
        return list(result["messages"][sent:])
    return []


def _record_usage(messages: list[Any]) -> None:
    usages = [m.usage_metadata for m in messages if isinstance(m, AIMessage) and m.usage_metadata]
    if usages:
        record_usage(
            input_tokens=sum(usage["input_tokens"] for usage in usages),
            output_tokens=sum(usage["output_tokens"] for usage in usages),
        )


def _output(result: Any, produced: list[Any]) -> Any:
    if isinstance(result, Mapping):
        structured = result.get("structured_response")
        if structured is not None:
            return _json(structured)
        messages = result.get("messages")
        if isinstance(messages, list):
            answers = [m for m in (produced or messages) if isinstance(m, AIMessage)]
            return answers[-1].text if answers else None
    return _json(result)


def _json(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return dataclasses.asdict(value)
    try:
        json.dumps(value)
    except (TypeError, ValueError):
        return str(value)
    return value
