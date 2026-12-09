"""The fixture that starts a server of `ratel_ai.serve`."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from typing import Any

import pytest
from ratel_ai.serve import RunArgs, ServeHandle, start_server


@pytest.fixture
def start() -> Iterator[Callable[..., str]]:
    handles: list[ServeHandle] = []

    def _start(run: Callable[[RunArgs], Any]) -> str:
        handle = start_server(run, port=0, host="127.0.0.1")
        handles.append(handle)
        return f"http://127.0.0.1:{handle.port}"

    yield _start
    for handle in handles:
        handle.close()


@pytest.fixture(autouse=True, scope="session")
def no_tracing() -> None:
    # The SDK's traces go to OpenAI: none in the tests.
    from agents import set_tracing_disabled

    set_tracing_disabled(True)
