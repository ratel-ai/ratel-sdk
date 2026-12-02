"""mypy checks a fake against its tool: the arguments (without the `RunContext`) and the result."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

MYPY_SNIPPET = """
from pydantic_ai import RunContext
from ratel_ai_pydantic_ai import fake


def lookup(order_id: str) -> dict[str, str]:
    return {}


async def refund(ctx: RunContext[int], order_id: str, reason: str | None = None) -> str:
    return ""


async def fake_refund(order_id: str, reason: str | None = None) -> str:
    return ""


fakes = [
    fake(lookup, lambda order_id: {"status": order_id}),
    fake(lookup, {"status": "shipped"}),
    fake(refund, fake_refund),
    fake(refund, lambda order_id, reason=None: "refunded"),
    fake(refund, "refunded"),
    fake("create_issue", {"id": 1}),
    fake(lookup, lambda order_id: 42),  # wrong
    fake(lookup, lambda order: {"status": order}),  # wrong
    fake(lookup, 42),  # wrong
    fake(refund, {"status": "refunded"}),  # wrong
]
"""


def test_mypy_rejects_a_fake_of_the_wrong_type(tmp_path: Path) -> None:
    snippet = tmp_path / "fakes.py"
    snippet.write_text(MYPY_SNIPPET.lstrip())
    mypy = Path(sys.executable).with_name("mypy")
    result = subprocess.run(
        [str(mypy), "--strict", "--no-incremental", str(snippet)],
        capture_output=True,
        text=True,
        cwd=Path(__file__).parent.parent,
    )
    expected = {
        number
        for number, line in enumerate(MYPY_SNIPPET.lstrip().splitlines(), start=1)
        if line.endswith("# wrong")
    }
    errors = {
        int(line.split(":")[1])
        for line in result.stdout.splitlines()
        if line.startswith(str(snippet)) and ": error:" in line
    }
    assert errors == expected, result.stdout
