"""What the tests share: a scripted model and a run request."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

from pydantic_ai.messages import (
    ModelMessage,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel

#: The description of each tool that the scripted model saw, one entry per model request.
seen_descriptions: list[dict[str, str | None]] = []
#: The messages that the scripted model got, one entry per model request.
seen_messages: list[list[ModelMessage]] = []


def scripted(tool_name: str | None, args: dict[str, Any] | None = None) -> FunctionModel:
    """A model that calls one tool, then answers with what the tool returned."""

    def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        seen_descriptions.append({t.name: t.description for t in info.function_tools})
        seen_messages.append(list(messages))
        returns = [
            part
            for message in messages
            for part in getattr(message, "parts", [])
            if isinstance(part, ToolReturnPart)
        ]
        if returns:
            return ModelResponse(parts=[TextPart(json.dumps(returns[-1].content))])
        if tool_name is None:
            return ModelResponse(parts=[TextPart("done")])
        return ModelResponse(parts=[ToolCallPart(tool_name, args or {})])

    return FunctionModel(respond)


def post(base: str, tools: dict[str, Any], **extra: Any) -> tuple[int, dict[str, Any]]:
    body = {"v": 1, "runId": "r", "input": {}, "params": {}, "tools": tools, "fixtures": []}
    body.update(extra)
    req = urllib.request.Request(
        base + "/ratel/run",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())
