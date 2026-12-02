"""What the tests share: a scripted chat model and a run request."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from typing import Any

from langchain_core.callbacks import CallbackManagerForLLMRun
from langchain_core.language_models import BaseChatModel, LanguageModelInput
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.runnables import Runnable
from langchain_core.tools import BaseTool
from langchain_core.utils.function_calling import convert_to_openai_tool

#: The description of each tool that the scripted model saw, one entry per model request.
seen_descriptions: list[dict[str, str]] = []
#: The messages that the scripted model got, one entry per model request.
seen_messages: list[list[BaseMessage]] = []

USAGE = {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}


class ScriptedModel(BaseChatModel):
    """A model that calls one tool, then answers with what the tool returned."""

    tool_name: str | None = None
    args: dict[str, Any] = {}

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(
        self,
        tools: Sequence[dict[str, Any] | type | Callable[..., Any] | BaseTool],
        **kwargs: Any,
    ) -> Runnable[LanguageModelInput, AIMessage]:
        return self.bind(tools=[convert_to_openai_tool(tool) for tool in tools], **kwargs)

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        tools = kwargs.get("tools") or []
        seen_descriptions.append(
            {tool["function"]["name"]: tool["function"]["description"] for tool in tools}
        )
        seen_messages.append(list(messages))
        returns = [message for message in messages if isinstance(message, ToolMessage)]
        if returns:
            answer = AIMessage(content=returns[-1].text, usage_metadata=USAGE)
        elif self.tool_name is None:
            answer = AIMessage(content="done", usage_metadata=USAGE)
        else:
            call = {"name": self.tool_name, "args": self.args, "id": "call_1", "type": "tool_call"}
            answer = AIMessage(content="", tool_calls=[call], usage_metadata=USAGE)
        return ChatResult(generations=[ChatGeneration(message=answer)])


def scripted(tool_name: str | None, args: dict[str, Any] | None = None) -> ScriptedModel:
    return ScriptedModel(tool_name=tool_name, args=args or {})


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
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())
