"""The tool catalog adopts the synced intent graph also while its registry is busy.

The port of ratel-platform.intent-graph.test.ts. A dense operation (a semantic or
hybrid register or search) holds the registry, and
``experimental_enable_adaptive_ranking`` refuses with "registry busy" meanwhile.
"""

from __future__ import annotations

import asyncio
import json
import threading
import warnings
from typing import Any, Callable

import pytest

from ratel_ai import ExecutableTool, IntentGraph, ToolCatalog, ratel
from ratel_ai.platform._graph_adoption import GraphAdoption
from ratel_ai.platform.testing import MockPlatform

MOCK_BASE_URL = "https://mock.test/api/v1"
BUSY = "registry busy; await the active operation"


def _tool(tool_id: str) -> ExecutableTool:
    return ExecutableTool(
        id=tool_id,
        name=tool_id,
        description=f"{tool_id} rolls back deploys",
        input_schema={"type": "object"},
        output_schema={"type": "string"},
        execute=lambda _args: "ok",
    )


def _runtime(mock: MockPlatform, url: str) -> Any:
    return ratel(
        method="semantic",
        embedding={"url": url, "model": "test-model"},
        events={"source_id": "agent"},
        platform={
            "api_key": mock.api_key,
            "base_url": MOCK_BASE_URL,
            "transport": mock,
            "events": False,
            "intent_graph": True,
        },
    )


def _status(r: Any) -> str:
    return str(r.tools.catalog.experimental_adaptive_ranking_status)


async def _started(event: threading.Event) -> None:
    assert await asyncio.to_thread(event.wait, 5)


async def test_adopts_a_graph_that_loads_during_a_dense_register(
    mock: MockPlatform, controlled_embedding_endpoint: Any
) -> None:
    url, request_started, send_response = controlled_embedding_endpoint
    mock.seed_intent_graph("agent", json.loads(IntentGraph().to_json()))
    r = _runtime(mock, url)
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        registering = asyncio.ensure_future(r.tools.register([_tool("rollback")]))
        await _started(request_started)
        ready = asyncio.ensure_future(r.platform.ready())
        await asyncio.sleep(0.05)

        # The register still holds the registry: ranking waits, and so does ready().
        assert _status(r).startswith("inactive")
        assert not ready.done()

        send_response.set()
        await registering
        await ready
    assert _status(r).startswith("active")

    # The sync survived too: later usage reaches Platform.
    r.tools.catalog.experimental_record_baseline_turn(query="roll back", invoked=["rollback"])
    await r.platform.flush()
    assert mock.intent_graphs["agent"].rev > 0
    await r.platform.close()


async def test_close_does_not_wait_for_a_busy_registry(
    mock: MockPlatform, controlled_embedding_endpoint: Any
) -> None:
    url, request_started, send_response = controlled_embedding_endpoint
    r = _runtime(mock, url)
    registering = asyncio.ensure_future(r.tools.register([_tool("rollback")]))
    await _started(request_started)
    ready = asyncio.ensure_future(r.platform.ready())
    await asyncio.sleep(0.05)

    await asyncio.wait_for(r.platform.close(), timeout=2)
    await asyncio.wait_for(ready, timeout=2)

    send_response.set()
    await registering
    assert _status(r).startswith("inactive")


async def test_the_idle_callback_runs_before_the_caller_resumes(
    controlled_embedding_endpoint: Any,
) -> None:
    url, request_started, send_response = controlled_embedding_endpoint
    catalog = ToolCatalog(method="semantic", embedding={"url": url, "model": "test-model"})
    assert catalog._on_registry_idle(lambda: None) is False
    order: list[str] = []

    async def register() -> None:
        await catalog.register(_tool("rollback"))
        order.append("caller")

    def idle() -> None:
        catalog.experimental_enable_adaptive_ranking(IntentGraph())
        order.append("idle")

    registering = asyncio.ensure_future(register())
    await _started(request_started)
    assert catalog._on_registry_idle(idle) is True
    send_response.set()
    await registering

    assert order == ["idle", "caller"]
    assert catalog._on_registry_idle(lambda: None) is False


class _Registry:
    """A registry stand-in that is busy until `settle`."""

    def __init__(self) -> None:
        self.busy = True
        self.adopted: list[Any] = []
        self.callbacks: list[Callable[[], None]] = []

    def rank(self, graph: Any) -> None:
        if self.busy:
            raise RuntimeError(BUSY)
        self.adopted.append(graph)

    def on_idle(self, callback: Callable[[], None]) -> bool:
        if self.busy:
            self.callbacks.append(callback)
        return self.busy

    def settle(self) -> None:
        self.busy = False
        callbacks, self.callbacks = self.callbacks, []
        for callback in callbacks:
            callback()


def _graph() -> Any:
    return IntentGraph()


async def test_only_the_newest_waiting_graph_is_adopted() -> None:
    registry = _Registry()
    adoption = GraphAdoption(registry.rank, registry.on_idle)
    first, second = _graph(), _graph()

    adoption.adopt(first)
    adoption.adopt(second)
    assert len(registry.callbacks) == 1
    registry.settle()

    assert registry.adopted == [second]
    await asyncio.wait_for(adoption.settled(), timeout=1)


async def test_the_registry_may_settle_on_another_thread() -> None:
    registry = _Registry()
    adoption = GraphAdoption(registry.rank, registry.on_idle)
    graph = _graph()
    adoption.adopt(graph)

    await asyncio.to_thread(registry.settle)
    await asyncio.wait_for(adoption.settled(), timeout=1)

    assert registry.adopted == [graph]


async def test_after_the_deadline_ready_proceeds_and_the_graph_still_waits() -> None:
    registry = _Registry()
    adoption = GraphAdoption(registry.rank, registry.on_idle, timeout=0.02)
    graph = _graph()

    with pytest.warns(RuntimeWarning, match="has not adopted the intent graph yet"):
        adoption.adopt(graph)
        await asyncio.wait_for(adoption.settled(), timeout=1)
    assert registry.adopted == []

    registry.settle()
    assert registry.adopted == [graph]


async def test_a_registry_that_settles_between_the_refusal_and_the_wait_is_retried() -> None:
    registry = _Registry()

    def on_idle(_callback: Callable[[], None]) -> bool:
        registry.busy = False
        return False

    adoption = GraphAdoption(registry.rank, on_idle)
    graph = _graph()
    adoption.adopt(graph)

    assert registry.adopted == [graph]


async def test_another_error_warns_at_once_and_does_not_wait() -> None:
    def rank(_graph: Any) -> None:
        raise RuntimeError("lock poisoned")

    registry = _Registry()
    adoption = GraphAdoption(rank, registry.on_idle)
    with pytest.warns(RuntimeWarning, match="did not adopt the intent graph.*lock poisoned"):
        adoption.adopt(_graph())

    assert registry.callbacks == []
    await asyncio.wait_for(adoption.settled(), timeout=1)


async def test_close_cancels_the_wait() -> None:
    registry = _Registry()
    adoption = GraphAdoption(registry.rank, registry.on_idle)
    adoption.adopt(_graph())
    waiting = asyncio.ensure_future(adoption.settled())
    await asyncio.sleep(0)

    adoption.close()
    await asyncio.wait_for(waiting, timeout=1)
    registry.settle()
    adoption.adopt(_graph())

    assert registry.adopted == []
