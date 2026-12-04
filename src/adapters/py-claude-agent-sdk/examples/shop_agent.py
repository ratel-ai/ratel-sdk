"""A support agent on the Claude Agent SDK: its tools and its options, as in production.

Two shop tools on an in-process MCP server. `with_ratel` puts them in the agent's Ratel catalog
and adds the hooks for the built-in tools; outside a sandbox run, everything runs as before.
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

from ratel_claude_agent_sdk import with_ratel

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


#: The agent: the options of each `query()`.
OPTIONS = ClaudeAgentOptions(
    system_prompt="You are the support agent of a web shop. Use the shop tools to act.",
    mcp_servers={
        "shop": create_sdk_mcp_server("shop", "1.0.0", tools=[lookup_order, refund_order]),
    },
    allowed_tools=["mcp__shop__lookup_order", "mcp__shop__refund_order"],
    max_turns=8,
)

# In production: the tools go in the agent's Ratel catalog at their first call.
PRODUCTION = with_ratel(OPTIONS, agent="shop-support")


async def answer(question: str) -> str:
    """Answer one customer message in production."""
    reply = ""
    async for message in query(prompt=question, options=PRODUCTION):
        if isinstance(message, ResultMessage) and message.subtype == "success":
            reply = message.result or ""
    return reply
