"""A real `query()` through Claude Code: it needs ANTHROPIC_API_KEY, and is skipped without one."""

from __future__ import annotations

import os
from collections.abc import Iterator

import pytest
from ratel_ai.tools import agent_run

from examples.sandbox import FAKES
from examples.shop_agent import OPTIONS
from ratel_claude_agent_sdk import _runner
from tests._run import close_all, post, start

pytestmark = pytest.mark.skipif(
    not os.environ.get("ANTHROPIC_API_KEY"), reason="a real query() needs ANTHROPIC_API_KEY"
)


@pytest.fixture(autouse=True)
def clean() -> Iterator[None]:
    yield
    close_all()


def test_simulates_the_shop_tools_and_denies_built_ins_that_are_not_live() -> None:
    # What `serve(OPTIONS, agent=..., fakes=FAKES)` runs, on a free port.
    handle = start(agent_run(_runner(OPTIONS, "shop-support"), fakes=FAKES))
    status, body = post(
        handle,
        {"lookup_order": {"mode": "simulated"}, "refund_order": {"mode": "simulated"}},
        input={"message": "Please refund order 42, it arrived broken. Check it first."},
    )
    assert status == 200
    calls = body.get("toolCalls", [])
    assert "refund_order" in [call["name"] for call in calls]
    for call in calls:
        if call["name"] in ("lookup_order", "refund_order"):
            assert call["mode"] == "simulated"
            assert "error" not in call
        else:
            assert call["error"]["code"] == "not_live"
    assert [t["name"] for t in body["declaredTools"]] == ["lookup_order", "refund_order"]
    assert isinstance(body["output"], str)
    assert body["usage"]["costUsd"] > 0
