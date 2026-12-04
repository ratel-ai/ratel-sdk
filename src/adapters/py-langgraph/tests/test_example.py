"""The example sandbox answers a run with every tool simulated, with no API key."""

from __future__ import annotations

from collections.abc import Callable

from examples import support_agent
from ratel_ai_langgraph import run_function
from tests.helpers import post


def test_the_example_answers_a_simulated_run(start: Callable[..., str]) -> None:
    run = run_function(support_agent.build_graph, fakes=support_agent.FAKES)
    status, answer = post(start(run), {}, input={"message": "refund 42"})
    assert status == 200, answer
    assert answer["output"] == "Order 42 is refunded."
    names = {call["name"] for call in answer["toolCalls"]}
    assert names == {"load_policy", "lookup_order", "refund_order"}
    assert {call["mode"] for call in answer["toolCalls"]} == {"simulated"}
    assert {tool["name"] for tool in answer["declaredTools"]} == {"lookup_order", "refund_order"}
