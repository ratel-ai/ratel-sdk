"""The example sandbox answers a run with every tool simulated, with no API key."""

from __future__ import annotations

import json
import urllib.request
from typing import Any

from ratel_ai.serve import _clear_declared_tools, start_server

from examples import support_agent


def test_the_example_answers_a_simulated_run() -> None:
    _clear_declared_tools()
    handle = start_server(support_agent.run, port=0, host="127.0.0.1")
    try:
        body = {
            "v": 1,
            "runId": "r",
            "input": {"message": "refund 42"},
            "params": {},
            "tools": {},
            "fixtures": [],
        }
        req = urllib.request.Request(
            f"http://127.0.0.1:{handle.port}/ratel/run",
            data=json.dumps(body).encode(),
            method="POST",
            headers={"content-type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=30) as res:
            answer: dict[str, Any] = json.loads(res.read())
    finally:
        handle.close()
        _clear_declared_tools()
    names = {call["name"] for call in answer["toolCalls"]}
    assert names == {"load_policy", "lookup_order", "refund_order"}
    assert {call["mode"] for call in answer["toolCalls"]} == {"simulated"}
    assert {tool["name"] for tool in answer["declaredTools"]} == {"lookup_order", "refund_order"}
