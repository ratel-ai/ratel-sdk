"""The eval entry of the shop agent: serves POST /ratel/run on $PORT.

    ANTHROPIC_API_KEY=... python -m examples.sandbox

Each run calls `query()` with the agent's options. The shop tools answer in the run's modes, from
these fakes in mode simulated; the built-in tools of Claude Code act only in mode live.
"""

from __future__ import annotations

import json
from typing import Any

from examples.shop_agent import OPTIONS, lookup_order, refund_order
from ratel_claude_agent_sdk import fake, serve


def text(value: Any) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": json.dumps(value)}]}


#: The fakes of the shop tools, for the runs that simulate them.
FAKES = [
    fake(
        lookup_order,
        lambda order_id: text({"order_id": order_id, "status": "delivered", "total": 42}),
    ),
    fake(refund_order, lambda order_id, reason="": text({"order_id": order_id, "refunded": True})),
]

if __name__ == "__main__":
    serve(OPTIONS, agent="shop-support", fakes=FAKES)
