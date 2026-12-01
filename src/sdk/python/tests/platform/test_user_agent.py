"""The `User-Agent` that names the Python SDK to a Ratel API (ADR 0014 of ratel-ai/ratel)."""

from __future__ import annotations

import re
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from ratel_ai.platform import PlatformHttpClient, UrllibTransport, resolve_platform_config
from ratel_ai.platform.user_agent import SDK_VERSION, sdk_user_agent

PYPROJECT = Path(__file__).resolve().parents[2] / "pyproject.toml"


def _manifest_version() -> str:
    # No tomllib: the suite also runs on Python 3.9.
    match = re.search(r'^version\s*=\s*"([^"]+)"', PYPROJECT.read_text(), re.MULTILINE)
    assert match is not None
    return match.group(1)


@pytest.fixture
def ratel_server() -> Iterator[tuple[str, list[dict[str, str]]]]:
    received: list[dict[str, str]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server API
            received.append({name.lower(): value for name, value in self.headers.items()})
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/api/v1", received
    finally:
        server.shutdown()
        server.server_close()


def test_names_the_sdk_with_the_version_of_its_pyproject_and_the_python_version() -> None:
    assert SDK_VERSION == _manifest_version()
    python = f"{sys.version_info.major}.{sys.version_info.minor}"
    assert sdk_user_agent() == f"ratel-sdk-python/{_manifest_version()} python/{python}"


async def test_each_platform_request_carries_the_sdk_user_agent(
    ratel_server: tuple[str, list[dict[str, str]]],
) -> None:
    base_url, received = ratel_server
    config = resolve_platform_config(api_key="rtl_k", base_url=base_url, env={})
    client = PlatformHttpClient(config, transport=UrllibTransport())

    await client.request("GET", "/skills")
    await client.request("GET", "/skills", headers={"User-Agent": "mine/1"})

    assert [headers["user-agent"] for headers in received] == [sdk_user_agent(), "mine/1"]
