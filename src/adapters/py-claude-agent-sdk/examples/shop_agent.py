"""A support agent on the Claude Agent SDK, runnable as a Ratel sandbox.

    ANTHROPIC_API_KEY=... python -m examples.shop_agent     # serves POST /ratel/run on $PORT

Its two shop tools live in an in-process MCP server hooked with
`ratel_tools(tools, claude_agent_sdk())`; the built-in tools
of Claude Code go through `ratel_hooks()`.
"""

from __future__ import annotations

import json
import urllib.request
from typing import Any

from claude_agent_sdk import (
    ClaudeAgentOptions,
    ResultMessage,
    create_sdk_mcp_server,
    query,
    tool,
)
from ratel_ai.serve import RunArgs, record_usage, serve
from ratel_ai.tools import ratel_tools

from ratel_claude_agent_sdk import claude_agent_sdk, ratel_hooks

SHOP = "https://shop.example.com/api/orders"


@tool("lookup_order", "Look up an order by its id: its status and its total.", {"order_id": str})
async def lookup_order(args: dict[str, Any]) -> dict[str, Any]:
    with urllib.request.urlopen(f"{SHOP}/{args['order_id']}") as res:
        return {"content": [{"type": "text", "text": res.read().decode()}]}


@tool("refund_order", "Refund a paid order in full.", {"order_id": str, "reason": str})
async def refund_order(args: dict[str, Any]) -> dict[str, Any]:
    body = json.dumps({"reason": args["reason"]}).encode()
    request = urllib.request.Request(f"{SHOP}/{args['order_id']}/refund", data=body, method="POST")
    with urllib.request.urlopen(request) as res:
        return {"content": [{"type": "text", "text": res.read().decode()}]}


#: The fakes of the shop tools, for the runs that simulate them.
FAKES: dict[str, Any] = {
    "lookup_order": lambda order_id: {"order_id": order_id, "status": "delivered", "total": 42},
    "refund_order": lambda order_id, reason="": {"order_id": order_id, "refunded": True},
}


async def answer(question: str) -> str:
    """Answer one customer message. The tools are built here, inside the run."""
    tools = ratel_tools([lookup_order, refund_order], claude_agent_sdk(), fakes=FAKES)
    shop = create_sdk_mcp_server("shop", version="1.0.0", tools=tools)
    options = ClaudeAgentOptions(
        system_prompt="You are the support agent of a web shop. Use the shop tools to act.",
        mcp_servers={"shop": shop},
        allowed_tools=["mcp__shop__lookup_order", "mcp__shop__refund_order"],
        hooks=ratel_hooks(),
        max_turns=8,
    )
    reply = ""
    async for message in query(prompt=question, options=options):
        if isinstance(message, ResultMessage):
            usage = message.usage or {}
            record_usage(
                input_tokens=usage.get("input_tokens"),
                output_tokens=usage.get("output_tokens"),
                cost_usd=message.total_cost_usd,
            )
            reply = message.result or ""
    return reply


async def run(args: RunArgs) -> dict[str, str]:
    """The run function of the sandbox."""
    message = args.input.get("message", "") if isinstance(args.input, dict) else ""
    return {"reply": await answer(str(message))}


if __name__ == "__main__":
    serve(run)
