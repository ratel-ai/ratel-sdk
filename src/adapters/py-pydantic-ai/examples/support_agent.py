"""A support agent on Pydantic AI, served as a Ratel sandbox.

    uv run python examples/support_agent.py   # serves POST /ratel/run on $PORT, else 8080

`RATEL_EXAMPLE_MODEL` names the model (default `test`, Pydantic AI's TestModel: no API key).
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

from pydantic_ai import Agent, RunContext
from ratel_ai.serve import tool as context_function

from ratel_ai_pydantic_ai import fake, serve


@dataclass
class Deps:
    """What the agent gets from the app: here, the name of the shop."""

    shop: str


ORDERS = {"42": {"status": "shipped", "total": 30}}


def lookup_order(order_id: str) -> dict[str, Any]:
    """Find an order by its id.

    Args:
        order_id: The id of the order.
    """
    return {"order_id": order_id, **ORDERS.get(order_id, {"status": "unknown"})}


async def refund_order(ctx: RunContext[Deps], order_id: str, reason: str) -> dict[str, Any]:
    """Refund an order.

    Args:
        ctx: The run context.
        order_id: The id of the order.
        reason: Why the customer asks for a refund.
    """
    # The real call to the payment provider goes here.
    return {"order_id": order_id, "status": "refunded", "shop": ctx.deps.shop}


def load_policy(shop: str) -> str:
    """A context function: the code calls it, not the model."""
    return f"{shop} refunds orders within 30 days."


policy = context_function("load_policy", load_policy, fake=lambda shop: "Refunds within 30 days.")

agent = Agent(
    os.environ.get("RATEL_EXAMPLE_MODEL", "test"),
    name="support",
    deps_type=Deps,
    tools=[lookup_order],
    instructions=lambda ctx: policy(shop=ctx.deps.shop),
)
agent.tool(refund_order)

FAKES = [
    fake(lookup_order, lambda order_id: {"order_id": order_id, "status": "shipped"}),
    fake(refund_order, {"status": "refunded"}),
]


def deps(call: Any) -> Deps:
    """The agent's deps for one run."""
    return Deps(shop="Acme")


if __name__ == "__main__":
    serve(agent, fakes=FAKES, deps=deps)
