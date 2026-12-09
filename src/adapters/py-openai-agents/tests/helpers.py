"""What the tests share: a scripted model and a run request."""

from __future__ import annotations

import ast
import json
import urllib.error
import urllib.request
from typing import Any

from agents import FunctionTool
from agents.testing import ModelCall, ModelStep, ScriptedModel, assistant_message, function_call
from agents.usage import Usage

#: The description of each tool that the scripted model saw, one entry per model request.
seen_descriptions: list[dict[str, str]] = []
#: The input that the scripted model got, one entry per model request.
seen_inputs: list[Any] = []
#: The tools that the scripted model got, one entry per model request.
seen_tools: list[list[Any]] = []


def _output_text(output: Any) -> str:
    """The text of a tool's output as the model got it."""
    if isinstance(output, list):
        return "".join(part.get("text", "") for part in output if isinstance(part, dict))
    return str(output)


def as_json(text: str) -> Any:
    """A tool's output as JSON: the SDK sends a dict as its Python text."""
    try:
        return json.loads(text)
    except ValueError:
        return ast.literal_eval(text)


def scripted(
    tool_name: str | None, args: dict[str, Any] | None = None, runs: int = 4
) -> ScriptedModel:
    """A model that calls one tool, then answers with what the tool returned, as JSON."""

    def respond(call: ModelCall) -> Any:
        seen_descriptions.append(
            {tool.name: tool.description for tool in call.tools if isinstance(tool, FunctionTool)}
        )
        seen_inputs.append(call.input)
        seen_tools.append(list(call.tools))
        items = call.input if isinstance(call.input, list) else []
        outputs = [
            item["output"]
            for item in items
            if isinstance(item, dict) and item.get("type") == "function_call_output"
        ]
        usage = Usage(requests=1, input_tokens=10, output_tokens=5, total_tokens=15)
        if outputs:
            answer = json.dumps(as_json(_output_text(outputs[-1])))
            return ModelStep(output=[assistant_message(answer)], usage=usage)
        if tool_name is None:
            return ModelStep(output=[assistant_message("done")], usage=usage)
        call_item = function_call(tool_name, args or {}, call_id=f"call-{len(seen_inputs)}")
        return ModelStep(output=[call_item], usage=usage)

    return ScriptedModel([ModelStep.respond(respond) for _ in range(runs * 2)])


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
