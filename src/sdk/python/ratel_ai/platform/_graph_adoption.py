"""Hands the synced intent graph to the tool catalog (the port of ``GraphAdoption``)."""

from __future__ import annotations

import asyncio
import contextlib
import warnings
from typing import TYPE_CHECKING, Callable

if TYPE_CHECKING:
    from .._native import IntentGraph

__all__ = ["GraphAdoption", "warn_intent_graph_failure"]

#: Seconds `GraphAdoption.settled` waits for a busy registry.
_ADOPTION_TIMEOUT = 5 * 60.0

#: Tries per attempt when the registry settles between the refusal and the wait.
_MAX_TRIES = 3

_FAILED = "the tool catalog did not adopt the intent graph; ranking keeps the previous graph"
_DELAYED = (
    "the tool catalog has not adopted the intent graph yet; "
    "ranking keeps the previous graph until the registry's work settles"
)


class GraphAdoption:
    """Ranks with the newest graph now, or as soon as a busy registry settles.

    The catalog refuses a graph with "registry busy" while a dense operation (a
    semantic or hybrid register or search, an artifact warm) runs. The refused graph
    waits for the registry's idle callback, which on the same loop runs before the
    code that awaited the operation resumes. A newer graph replaces the waiting one.

    One deadline bounds `settled`, and so ``ready()``. When it passes, adoption warns
    and the graph still waits. Any other error warns and keeps the previous graph.

    The state belongs to the event loop that calls `adopt` first: a registry that
    settles on another thread schedules the attempt on that loop.
    """

    def __init__(
        self,
        rank: Callable[[IntentGraph], None],
        on_idle: Callable[[Callable[[], None]], bool],
        *,
        timeout: float = _ADOPTION_TIMEOUT,
    ) -> None:
        """Create the adoption.

        Args:
            rank: Ranks the catalog with a graph. It raises when the catalog refuses it.
            on_idle: Runs a callback once the registry settles, or returns `False`
                when no operation runs.
            timeout: Seconds `settled` waits for a busy registry.
        """
        self._rank = rank
        self._on_idle = on_idle
        self._timeout = timeout
        self._loop: asyncio.AbstractEventLoop | None = None
        self._waiting: IntentGraph | None = None
        self._armed = False
        self._deadline: asyncio.TimerHandle | None = None
        self._past_deadline = False
        self._closed = False
        self._waiters: list[asyncio.Future[None]] = []

    def adopt(self, graph: IntentGraph) -> None:
        """Rank with ``graph`` now, or once the registry settles. Call it on the loop."""
        if self._closed or graph is self._waiting:
            return
        if self._loop is None:
            self._loop = asyncio.get_running_loop()
        self._waiting = graph
        self._attempt()

    async def settled(self) -> None:
        """Wait until no graph waits, the deadline passes, or the adoption closes."""
        if self._waiting is None or self._past_deadline:
            return
        waiter: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._waiters.append(waiter)
        await waiter

    def close(self) -> None:
        """Cancel a waiting graph and ignore each later one. Idempotent."""
        self._closed = True
        self._settle()

    def _attempt(self) -> None:
        graph = self._waiting
        if self._closed or graph is None:
            return
        for _ in range(_MAX_TRIES):
            try:
                self._rank(graph)
            except Exception as error:
                failure = error
                if not _is_registry_busy(error):
                    break
                if self._wait_for_registry(error):
                    return
                # The registry settled on another thread since the refusal: try again.
            else:
                self._settle()
                return
        warn_intent_graph_failure(_FAILED, failure)
        self._settle()

    def _wait_for_registry(self, error: Exception) -> bool:
        if not self._armed:
            # Armed first: a registry on another thread may settle before `on_idle` returns.
            self._armed = True
            if not self._on_idle(self._registry_idle):
                self._armed = False
                return False
        if self._deadline is None and not self._past_deadline and self._loop is not None:
            self._deadline = self._loop.call_later(self._timeout, self._expire, error)
        return True

    def _registry_idle(self) -> None:
        """Attempt on the adoption's loop. The registry calls this from any thread."""
        loop = self._loop
        try:
            on_loop = asyncio.get_running_loop() is loop
        except RuntimeError:
            on_loop = False
        if on_loop:
            self._retry()
        elif loop is not None:
            with contextlib.suppress(RuntimeError):
                # A closed loop has no Platform features left to serve.
                loop.call_soon_threadsafe(self._retry)

    def _retry(self) -> None:
        self._armed = False
        self._attempt()

    def _expire(self, error: Exception) -> None:
        self._deadline = None
        self._past_deadline = True
        warn_intent_graph_failure(_DELAYED, error)
        self._release()

    def _settle(self) -> None:
        if self._deadline is not None:
            self._deadline.cancel()
            self._deadline = None
        self._waiting = None
        self._past_deadline = False
        self._release()

    def _release(self) -> None:
        waiters, self._waiters = self._waiters, []
        for waiter in waiters:
            if not waiter.done():
                waiter.set_result(None)


def _is_registry_busy(error: Exception) -> bool:
    # Imported here: `ratel_ai.catalog` loads the native module.
    from ..catalog import _REGISTRY_BUSY

    return isinstance(error, RuntimeError) and str(error) == _REGISTRY_BUSY


def warn_intent_graph_failure(what: str, error: BaseException) -> None:
    """Warn that an intent graph step failed. Never raises."""
    with contextlib.suppress(Exception):
        warnings.warn(f"[ratel-platform] {what}: {error}", RuntimeWarning, stacklevel=2)
