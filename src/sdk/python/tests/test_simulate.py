"""`ratel_ai.serve.simulate`: a fake handler that asks Ratel's simulate route."""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

import pytest

from ratel_ai.serve import RunArgs, ServeHandle, ToolCallError, simulate, start_server, tool

Reply = tuple[Any, ...]


class FakeRatel:
    """A stand-in for Ratel's simulate route: answers each request with the next reply."""

    def __init__(self, replies: list[Reply]) -> None:
        self.replies = replies
        self.seen: list[dict[str, Any]] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                owner.seen.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("authorization"),
                        "body": json.loads(self.rfile.read(length)),
                    }
                )
                reply = owner.replies[min(len(owner.seen), len(owner.replies)) - 1]
                status, body = reply[0], reply[1]
                headers = reply[2] if len(reply) > 2 else {}
                data = json.dumps(body).encode()
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:  # noqa: N802
                # A followed redirect of a POST arrives as a GET: record it too.
                owner.seen.append(
                    {"path": self.path, "authorization": self.headers.get("authorization")}
                )
                self.send_response(200)
                self.send_header("content-length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}/api/v1"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def ratel(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[list[Reply]], FakeRatel]]:
    fakes: list[FakeRatel] = []

    def make(replies: list[Reply]) -> FakeRatel:
        fake = FakeRatel(replies)
        fakes.append(fake)
        monkeypatch.setenv("RATEL_BASE_URL", fake.base)
        monkeypatch.setenv("RATEL_API_KEY", "rtl_run_test-token")
        return fake

    yield make
    for fake in fakes:
        fake.close()


def lookup(order_id: str) -> Any:
    raise AssertionError("the real tool must not run")


async def lookup_async(order_id: str) -> Any:
    raise AssertionError("the real tool must not run")


lookup_order = tool(
    "lookup_order",
    lookup,
    fake=simulate(description="Finds an order.", schema={"type": "object"}),
)
lookup_order_async = tool("lookup_order", lookup_async, fake=simulate())


def run_once(run: Callable[[RunArgs], Any]) -> dict[str, Any]:
    handle: ServeHandle = start_server(run, port=0, host="127.0.0.1")
    try:
        request = {
            "v": 1,
            "runId": "run_42",
            "input": {"message": "where is my order"},
            "params": {},
            "tools": {},
            "fixtures": [],
        }
        req = urllib.request.Request(
            f"http://127.0.0.1:{handle.port}/ratel/run",
            data=json.dumps(request).encode(),
            method="POST",
            headers={"content-type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read())
    finally:
        handle.close()


def guarded(call: Callable[[], Any]) -> Any:
    try:
        return {"result": call()}
    except ToolCallError as error:
        return {"error": error.code}


def test_posts_the_call_with_the_run_token_and_returns_the_result(
    ratel: Callable[[list[Reply]], FakeRatel],
) -> None:
    fake = ratel([(200, {"result": {"status": "shipped"}, "source": "recorded"})])
    response = run_once(lambda args: guarded(lambda: lookup_order(order_id="A1")))
    assert response["output"] == {"result": {"status": "shipped"}}
    assert fake.seen == [
        {
            "path": "/api/v1/sandbox-runs/run_42/simulate",
            "authorization": "Bearer rtl_run_test-token",
            "body": {
                "tool": "lookup_order",
                "args": {"order_id": "A1"},
                "schema": {"type": "object"},
                "description": "Finds an order.",
            },
        }
    ]
    assert response["toolCalls"] == [
        {
            "name": "lookup_order",
            "args": {"order_id": "A1"},
            "mode": "simulated",
            "result": {"status": "shipped"},
        }
    ]


def test_an_async_tool_gets_the_answer_too(ratel: Callable[[list[Reply]], FakeRatel]) -> None:
    ratel([(200, {"result": "async answer"})])

    async def run(args: RunArgs) -> Any:
        try:
            return {"result": await lookup_order_async(order_id="A1")}
        except ToolCallError as error:
            return {"error": error.code}

    assert run_once(run)["output"] == {"result": "async answer"}


def test_a_429_maps_to_simulator_budget(ratel: Callable[[list[Reply]], FakeRatel]) -> None:
    ratel([(429, {"error": "simulator_budget", "message": "used"})])
    response = run_once(lambda args: guarded(lambda: lookup_order(order_id="A1")))
    assert response["output"] == {"error": "simulator_budget"}
    assert response["toolCalls"][0]["error"]["code"] == "simulator_budget"


def test_retries_once_after_a_5xx(ratel: Callable[[list[Reply]], FakeRatel]) -> None:
    fake = ratel([(503, {}), (200, {"result": "second"})])
    response = run_once(lambda args: guarded(lambda: lookup_order(order_id="A1")))
    assert response["output"] == {"result": "second"}
    assert len(fake.seen) == 2


def test_fails_after_two_5xx_and_without_the_variables(
    ratel: Callable[[list[Reply]], FakeRatel], monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = ratel([(502, {})])
    response = run_once(lambda args: guarded(lambda: lookup_order(order_id="A1")))
    assert response["output"] == {"error": "simulator_failed"}
    assert len(fake.seen) == 2
    monkeypatch.delenv("RATEL_BASE_URL")
    response = run_once(lambda args: guarded(lambda: lookup_order(order_id="A1")))
    assert response["output"] == {"error": "no_simulator"}


def test_never_follows_a_redirect_with_the_run_token(
    ratel: Callable[[list[Reply]], FakeRatel],
) -> None:
    other = FakeRatel([(200, {"result": "from elsewhere"})])
    try:
        port = other.server.server_address[1]
        ratel([(302, {}, {"Location": f"http://localhost:{port}/steal"})])
        response = run_once(lambda args: guarded(lambda: lookup_order(order_id="A1")))
        assert response["output"] == {"error": "simulator_failed"}
        assert other.seen == []
    finally:
        other.close()
