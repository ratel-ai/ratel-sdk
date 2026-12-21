"""What counts as this computer, for the key and for the proxy. The Rust and
TypeScript tests read the same address list."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from socketserver import BaseRequestHandler, ThreadingTCPServer
from typing import Any

import pytest

from ratel_ai_rankers_plugin import (
    RankCandidate,
    RetrieverError,
    ratel_jev_plugin,
    ratel_openai_decision_plugin,
)

ADDRESSES = json.loads(
    (Path(__file__).parents[2] / "test-data" / "addresses.json").read_text(encoding="utf-8")
)
PROXY_VARIABLES = ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]
PLUGINS = [
    pytest.param(ratel_jev_plugin, "TYPESAFE_API_KEY", id="jev"),
    pytest.param(ratel_openai_decision_plugin, "OPENAI_API_KEY", id="openai-decision"),
]


class CountingServer:
    """Counts its connections, answers 500 and closes."""

    def __init__(self) -> None:
        self.connections = 0
        counter = self

        class Handler(BaseRequestHandler):
            def handle(self) -> None:
                counter.connections += 1
                self.request.recv(4096)
                self.request.sendall(
                    b"HTTP/1.1 500 no\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                )

        self.server = ThreadingTCPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def server() -> Iterator[CountingServer]:
    counting = CountingServer()
    yield counting
    counting.close()


@pytest.fixture
def proxy(monkeypatch: pytest.MonkeyPatch) -> Iterator[CountingServer]:
    counting = CountingServer()
    for name in PROXY_VARIABLES:
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.lower(), raising=False)
    monkeypatch.setenv("ALL_PROXY", f"http://127.0.0.1:{counting.port}")
    yield counting
    counting.close()


async def _code_at(plugin: Callable[..., Any], url: str, **config: str) -> str | None:
    """The error code of one ranking at ``url``."""
    candidates = [RankCandidate(id=i, text=i, kind="tool") for i in ("a", "b")]
    try:
        await plugin(url=url, **config).rerank("q", candidates, 2)
    except RetrieverError as error:
        return error.code
    return None


@pytest.mark.parametrize(("plugin", "key_env"), PLUGINS)
async def test_this_computer_needs_no_key_and_no_proxy(
    plugin: Callable[..., Any],
    key_env: str,
    server: CountingServer,
    proxy: CountingServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(key_env, raising=False)
    for host in ADDRESSES["thisComputer"]:
        # "Unreachable": the test server listens on 127.0.0.1 only.
        code = await _code_at(plugin, f"http://{host}:{server.port}")
        assert code in ("Http", "Unreachable"), host
        assert proxy.connections == 0, host
    assert server.connections > 0


@pytest.mark.parametrize(("plugin", "key_env"), PLUGINS)
async def test_another_computer_needs_a_key_before_any_request(
    plugin: Callable[..., Any],
    key_env: str,
    server: CountingServer,
    proxy: CountingServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for host in ADDRESSES["otherComputers"]:
        monkeypatch.delenv(key_env, raising=False)
        assert await _code_at(plugin, f"http://{host}:{server.port}") == "Config", host
        monkeypatch.setenv(key_env, "")
        assert await _code_at(plugin, f"http://{host}:{server.port}") == "Config", host
    assert proxy.connections + server.connections == 0


@pytest.mark.parametrize(("plugin", "key_env"), PLUGINS)
async def test_another_computer_is_asked_through_the_proxy(
    plugin: Callable[..., Any],
    key_env: str,
    server: CountingServer,
    proxy: CountingServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(key_env, "k")
    for i, host in enumerate(ADDRESSES["otherComputers"]):
        assert await _code_at(plugin, f"http://{host}:{server.port}") != "Config", host
        assert proxy.connections == i + 1, host
    assert server.connections == 0


@pytest.mark.parametrize(("plugin", "key_env"), PLUGINS)
async def test_a_named_key_is_needed_also_for_this_computer(
    plugin: Callable[..., Any], key_env: str, server: CountingServer
) -> None:
    url = f"http://127.0.0.1:{server.port}"
    code = await _code_at(plugin, url, api_key_env="RATEL_RANKERS_PY_UNSET_KEY")
    assert code == "Config"
    assert server.connections == 0
