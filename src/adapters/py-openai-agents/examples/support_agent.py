"""A support agent on the OpenAI Agents SDK, served as a Ratel sandbox.

    uv run python examples/support_agent.py   # serves POST /ratel/run on $PORT, else 8080

`RATEL_EXAMPLE_MODEL` names the model, such as `gpt-5-mini` (it needs `OPENAI_API_KEY`). Without
it, a scripted model calls both tools and answers: no API key.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Any

from agents import Agent, RunContextWrapper, function_tool
from agents.models.interface import Model
from agents.testing import ModelCall, ModelStep, ScriptedModel, assistant_message, function_call
from ratel_ai.serve import tool as context_function

from ratel_ai_openai_agents import fake, serve


@dataclass
class Shop:
    """The run's context: here, the name of the shop."""

    name: str


ORDERS = {"42": {"status": "shipped", "total": 30}}


@function_tool
def lookup_order(order_id: str) -> dict[str, Any]:
    """Find an order by its id.

    Args:
        order_id: The id of the order.
    """
    return {"order_id": order_id, **ORDERS.get(order_id, {"status": "unknown"})}


@function_tool
async def refund_order(ctx: RunContextWrapper[Shop], order_id: str, reason: str) -> dict[str, Any]:
    """Refund an order.

    Args:
        ctx: The run context.
        order_id: The id of the order.
        reason: Why the customer asks for a refund.
    """
    # The real call to the payment provider goes here.
    return {"order_id": order_id, "status": "refunded", "shop": ctx.context.name}


def load_policy(shop: str) -> str:
    """A context function: the code calls it, not the model."""
    return f"{shop} refunds orders within 30 days."


policy = context_function("load_policy", load_policy, fake=lambda shop: "Refunds within 30 days.")


def instructions(ctx: RunContextWrapper[Shop], agent: Agent[Shop]) -> str:
    """The agent's instructions, with the shop's refund policy."""
    return f"You are the support agent of {ctx.context.name}. {policy(shop=ctx.context.name)}"


def scripted_model() -> Model:
    """A model for the demo: it looks up order 42, refunds it, and answers."""

    def respond(call: ModelCall) -> ModelStep:
        items = call.input if isinstance(call.input, list) else []
        outputs = [item for item in items if item.get("type") == "function_call_output"]
        if outputs:
            return ModelStep(output=[assistant_message(f"Done: {outputs[-1]['output']}")])
        return ModelStep(
            output=[
                function_call("lookup_order", {"order_id": "42"}, call_id="lookup"),
                function_call(
                    "refund_order", {"order_id": "42", "reason": "late"}, call_id="refund"
                ),
            ]
        )

    return ScriptedModel([ModelStep.respond(respond) for _ in range(10_000)])


agent = Agent[Shop](
    name="support",
    model=os.environ.get("RATEL_EXAMPLE_MODEL") or scripted_model(),
    instructions=instructions,
    tools=[lookup_order, refund_order],
)

FAKES = [
    fake(lookup_order, lambda order_id: {"order_id": order_id, "status": "shipped"}),
    fake(refund_order, {"status": "refunded"}),
]


def shop(call: Any) -> Shop:
    """The run's context."""
    return Shop(name="Acme")


if __name__ == "__main__":
    print(json.dumps({"serving": agent.name}))
    serve(agent, fakes=FAKES, context=shop)
