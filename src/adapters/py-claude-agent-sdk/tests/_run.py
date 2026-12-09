"""Sandbox runs for the tests: start the server of `serve()` with a run function, send requests."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

from ratel_ai.serve import RunArgs, ServeHandle, start_server

_handles: list[ServeHandle] = []


def close_all() -> None:
    while _handles:
        _handles.pop().close()


def start(run: Callable[[RunArgs], Any]) -> ServeHandle:
    """Start a sandbox on a free port; `close_all` stops it."""
    handle = start_server(run, port=0, host="127.0.0.1")
    _handles.append(handle)
    return handle


def post(handle: ServeHandle, tools: dict[str, Any], **extra: Any) -> tuple[int, dict[str, Any]]:
    """Send one run request to a sandbox and read the response."""
    body = {"v": 1, "runId": "run_1", "input": {}, "params": {}, "tools": tools, "fixtures": []}
    body.update(extra)
    request = urllib.request.Request(
        f"http://127.0.0.1:{handle.port}/ratel/run",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=180) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def run_once(
    run: Callable[[RunArgs], Any], tools: dict[str, Any], **extra: Any
) -> tuple[int, dict[str, Any]]:
    """One sandbox run: start a sandbox, send one run request, read the response."""
    return post(start(run), tools, **extra)
