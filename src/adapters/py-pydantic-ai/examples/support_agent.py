"""A support agent on Pydantic AI, runnable as a Ratel sandbox.

The app and the sandbox both call `create_agent()`. The sandbox entry builds the agent inside each
run, so the tool modes and the descriptions of the run apply.

    uv run python examples/support_agent.py   # serves POST /ratel/run on $PORT, else 8080

`RATEL_EXAMPLE_MODEL` names the model (default `test`, Pydantic AI's TestModel: no API key).
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

from pydantic_ai import Agent, RunContext
from ratel_ai.serve import RunArgs, serve, tool
from ratel_ai.tools import ratel_tools

from ratel_pydantic_ai import pydantic_ai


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


#: The answers of the tools in mode `simulated`.
FAKES: dict[str, Any] = {
    "lookup_order": lambda order_id: {"order_id": order_id, "status": "shipped"},
    "refund_order": {"status": "refunded"},
}


def load_policy(shop: str) -> str:
    """A context function: the code calls it, not the model."""
    return f"{shop} refunds orders within 30 days."


policy = tool("load_policy", load_policy, fake=lambda shop: "Refunds within 30 days.")


def create_agent(model: str) -> Agent[Deps, str]:
    """The agent, with its tools under the tools hook."""
    return Agent(
        model,
        deps_type=Deps,
        tools=ratel_tools([lookup_order, refund_order], pydantic_ai, fakes=FAKES),
        instructions=lambda ctx: policy(shop=ctx.deps.shop),
    )


async def run(args: RunArgs) -> str:
    """One sandbox run: build the agent, answer the input."""
    agent = create_agent(os.environ.get("RATEL_EXAMPLE_MODEL", "test"))
    message = args.input.get("message", "") if isinstance(args.input, dict) else args.input
    result = await agent.run(str(message), deps=Deps(shop="Acme"))
    return result.output


if __name__ == "__main__":
    serve(run)
