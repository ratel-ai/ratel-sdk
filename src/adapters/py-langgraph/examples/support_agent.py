"""A support agent on LangGraph (`create_react_agent`), served as a Ratel sandbox.

    uv run python examples/support_agent.py   # serves POST /ratel/run on $PORT, else 8080

The model is a scripted one (no API key): it calls each tool once, then answers. Put your own
chat model in `model()`, such as `ChatOpenAI(model="gpt-5-mini")`.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from langchain_core.language_models import BaseChatModel, LanguageModelInput
from langchain_core.messages import AIMessage, AnyMessage, BaseMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.runnables import Runnable, RunnableConfig
from langchain_core.tools import BaseTool, tool
from langchain_core.utils.function_calling import convert_to_openai_tool
from langgraph.prebuilt import create_react_agent
from ratel_ai.serve import tool as context_function

from ratel_ai_langgraph import fake, serve, with_ratel

ORDERS = {"42": {"status": "shipped", "total": 30}}


@tool
def lookup_order(order_id: str) -> dict[str, Any]:
    """Find an order by its id.

    Args:
        order_id: The id of the order.
    """
    return {"order_id": order_id, **ORDERS.get(order_id, {"status": "unknown"})}


@tool
async def refund_order(order_id: str, reason: str, config: RunnableConfig) -> dict[str, Any]:
    """Refund an order.

    Args:
        order_id: The id of the order.
        reason: Why the customer asks for a refund.
        config: The run's config: the run's params are in `configurable`.
    """
    # The real call to the payment provider goes here.
    shop = config.get("configurable", {}).get("shop", "Acme")
    return {"order_id": order_id, "status": "refunded", "shop": shop}


def load_policy(shop: str) -> str:
    """A context function: the code calls it, not the model."""
    return f"{shop} refunds orders within 30 days."


policy = context_function("load_policy", load_policy, fake=lambda shop: "Refunds within 30 days.")


class _ScriptedModel(BaseChatModel):
    """Calls lookup_order, then refund_order, then answers."""

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(
        self, tools: Sequence[Any], **kwargs: Any
    ) -> Runnable[LanguageModelInput, AIMessage]:
        return self.bind(tools=[convert_to_openai_tool(t) for t in tools], **kwargs)

    def _generate(
        self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None, **kw: Any
    ) -> ChatResult:
        done = sum(isinstance(message, ToolMessage) for message in messages)
        calls = [
            ("lookup_order", {"order_id": "42"}),
            ("refund_order", {"order_id": "42", "reason": "late"}),
        ]
        if done < len(calls):
            name, args = calls[done]
            answer = AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": name}])
        else:
            answer = AIMessage(content="Order 42 is refunded.")
        return ChatResult(generations=[ChatGeneration(message=answer)])


def model() -> BaseChatModel:
    return _ScriptedModel()


def prompt(state: dict[str, Any]) -> list[AnyMessage]:
    return [SystemMessage(policy(shop="Acme")), *state["messages"]]


def tools() -> list[BaseTool]:
    return with_ratel([lookup_order, refund_order], agent="support")


def build_graph() -> Any:
    """The graph, built in each run: the model sees the descriptions the run sets."""
    return create_react_agent(model(), tools(), prompt=prompt)


FAKES = [
    fake(lookup_order, lambda order_id: {"order_id": order_id, "status": "shipped"}),
    fake(refund_order, {"status": "refunded"}),
]


if __name__ == "__main__":
    serve(build_graph, fakes=FAKES)
