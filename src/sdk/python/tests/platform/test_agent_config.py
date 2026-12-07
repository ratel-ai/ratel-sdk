"""protocol/agent-config/v1: the variable rule, the body parser, the client and MockPlatform.

The TypeScript twins are prompt-template.test.ts and agent-config.test.ts.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from ratel_ai.platform import (
    AgentConfigFresh,
    AgentConfigNotModified,
    PlatformError,
    RatelPlatformClient,
    TransportRequest,
    TransportResponse,
)
from ratel_ai.platform.agent_config import parse_agent_config_response
from ratel_ai.platform.prompt_template import prompt_variables, render_prompt
from ratel_ai.platform.testing import MockPlatform, json_response

MOCK_BASE_URL = "https://mock.test/api/v1"
VECTORS = json.loads(
    (
        Path(__file__).resolve().parents[5]
        / "protocol"
        / "agent-config"
        / "v1"
        / "conformance"
        / "agent-config-vectors.json"
    ).read_text(encoding="utf-8")
)
FULL: dict[str, Any] = next(
    v["body"] for v in VECTORS["responses"] if v["name"] == "one prompt and one model"
)
ETAG = f'"{FULL["configVersion"]}"'


# — the variable rule ————————————————————————————————————————————————————————


@pytest.mark.parametrize("vector", VECTORS["variables"], ids=lambda v: v["text"])
def test_prompt_variables_vectors(vector: dict[str, Any]) -> None:
    assert prompt_variables(vector["text"]) == vector["expected"]


@pytest.mark.parametrize("vector", VECTORS["render"], ids=lambda v: v["text"])
def test_render_prompt_vectors(vector: dict[str, Any]) -> None:
    rendered = render_prompt(vector["text"], vector["values"])
    assert {"text": rendered.text, "missing": list(rendered.missing)} == vector["expected"]


def test_white_space_is_the_white_space_of_javascript() -> None:
    #   and ﻿ are JavaScript white space; \x1c is Python white space only.
    assert prompt_variables("{{ a﻿}} {{\x1cb}}") == ["a"]


def test_a_name_is_ascii_only() -> None:
    assert prompt_variables("{{café}} {{x١}}") == []


# — the body parser ——————————————————————————————————————————————————————————


@pytest.mark.parametrize("vector", VECTORS["responses"], ids=lambda v: v["name"])
def test_parse_reads_each_vector_as_it_is(vector: dict[str, Any]) -> None:
    assert parse_agent_config_response(vector["body"]) == vector["body"]


def test_parse_drops_the_fields_it_does_not_know() -> None:
    body = {
        **FULL,
        "later": True,
        "prompts": [{**p, "tags": ["x"]} for p in FULL["prompts"]],
        "models": [{**m, "region": "eu"} for m in FULL["models"]],
    }
    assert parse_agent_config_response(body) == FULL


def _with_prompt(**fields: Any) -> dict[str, Any]:
    return {**FULL, "prompts": [{**FULL["prompts"][0], **fields}]}


def _with_model(**fields: Any) -> dict[str, Any]:
    return {**FULL, "models": [{**FULL["models"][0], **fields}]}


@pytest.mark.parametrize(
    "body",
    [
        None,
        {"configVersion": FULL["configVersion"], "models": []},
        {"prompts": [], "models": []},
        _with_prompt(text=3),
        _with_prompt(version=0),
        _with_prompt(version=1.5),
        _with_prompt(version=True),
        _with_prompt(variables=[1]),
        _with_model(name=""),
        _with_model(provider=None),
        _with_model(settings={"stop": ["x"]}),
        _with_model(settings={"temperature": float("nan")}),
        _with_model(settings=[]),
    ],
)
def test_parse_refuses_a_body_it_cannot_read(body: Any) -> None:
    with pytest.raises(TypeError):
        parse_agent_config_response(body)


# — the client ———————————————————————————————————————————————————————————————


class _Answer:
    """A transport that answers with ``respond`` and records each request."""

    def __init__(self, respond: TransportResponse) -> None:
        self.respond = respond
        self.requests: list[TransportRequest] = []

    async def send(self, request: TransportRequest) -> TransportResponse:
        self.requests.append(request)
        return self.respond


def _client(transport: Any) -> RatelPlatformClient:
    return RatelPlatformClient(api_key="rtl_test_key", base_url=MOCK_BASE_URL, transport=transport)


async def test_get_answers_200_with_the_etag_and_the_body() -> None:
    answer = _Answer(
        json_response({**FULL, "later": 1}, headers={"ETag": ETAG, "cache-control": "no-cache"})
    )

    result = await _client(answer).agent_config.get()

    assert result == AgentConfigFresh(etag=ETAG, body=FULL)
    assert result.status == 200
    request = answer.requests[0]
    assert request.method == "GET"
    assert request.url == f"{MOCK_BASE_URL}/agent-config"
    assert request.headers["authorization"] == "Bearer rtl_test_key"
    assert "if-none-match" not in request.headers


async def test_get_sends_if_none_match_and_answers_304() -> None:
    answer = _Answer(TransportResponse(status=304, headers={"etag": ETAG}, body=b""))

    result = await _client(answer).agent_config.get(if_none_match=ETAG)

    assert result == AgentConfigNotModified()
    assert result.status == 304
    assert answer.requests[0].headers["if-none-match"] == ETAG


async def test_a_200_without_an_etag_has_a_none_etag() -> None:
    result = await _client(_Answer(json_response(FULL))).agent_config.get()
    assert isinstance(result, AgentConfigFresh)
    assert result.etag is None


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (404, "not_found"),
        (401, "unauthorized"),
        (403, "forbidden"),
        (503, "unavailable"),
        (500, "server_error"),
    ],
)
async def test_get_raises_platform_error_on_a_refusal(status: int, code: str) -> None:
    answer = _Answer(json_response({"error": {"code": "x", "message": "refused"}}, status=status))
    with pytest.raises(PlatformError) as caught:
        await _client(answer).agent_config.get()
    assert (caught.value.status, caught.value.code) == (status, code)


@pytest.mark.parametrize(
    "response",
    [
        json_response({"configVersion": FULL["configVersion"], "prompts": "no", "models": []}),
        TransportResponse(status=200, headers={}, body=b"<html>"),
    ],
    ids=["bad body", "not json"],
)
async def test_get_raises_server_error_on_a_body_it_cannot_read(
    response: TransportResponse,
) -> None:
    with pytest.raises(PlatformError) as caught:
        await _client(_Answer(response)).agent_config.get()
    assert (caught.value.status, caught.value.code) == (200, "server_error")
    assert "agent config" in str(caught.value)


# — MockPlatform ——————————————————————————————————————————————————————————————


async def test_mock_serves_an_empty_config_with_the_hash_of_no_revisions() -> None:
    mock = MockPlatform()
    result = await _client(mock).agent_config.get()
    empty = VECTORS["responses"][0]["body"]
    assert result == AgentConfigFresh(etag=f'"{empty["configVersion"]}"', body=empty)


async def test_mock_serves_seeded_items_and_304_for_the_same_etag() -> None:
    mock = MockPlatform()
    mock.seed_prompt({"name": "support-agent", "text": "Hi {{company}}.", "version": 3})
    mock.seed_model({"name": "support-agent", "provider": "anthropic", "model": "claude-opus-5-5"})
    client = _client(mock)

    first = await client.agent_config.get()
    assert isinstance(first, AgentConfigFresh)
    assert first.body["prompts"] == [
        {
            "id": "support-agent",
            "name": "support-agent",
            "description": "",
            "text": "Hi {{company}}.",
            "variables": ["company"],
            "version": 3,
        }
    ]
    assert first.body["models"] == [
        {
            "id": "support-agent",
            "name": "support-agent",
            "description": "",
            "provider": "anthropic",
            "model": "claude-opus-5-5",
            "settings": {},
            "version": 1,
        }
    ]
    assert first.etag == f'"{first.body["configVersion"]}"'
    assert await client.agent_config.get(if_none_match=first.etag) == AgentConfigNotModified()

    mock.seed_prompt({"name": "support-agent", "text": "Hello {{company}}.", "version": 4})
    second = await client.agent_config.get(if_none_match=first.etag)
    assert isinstance(second, AgentConfigFresh)
    assert second.etag != first.etag


async def test_mock_answers_404_while_the_feature_is_off() -> None:
    mock = MockPlatform()
    mock.agent_config_enabled = False
    with pytest.raises(PlatformError) as caught:
        await _client(mock).agent_config.get()
    assert (caught.value.status, caught.value.code) == (404, "not_found")


async def test_mock_hashes_the_sorted_kind_id_version_lines() -> None:
    # sha256("model:support-agent:2\nprompt:support-agent:3"), as the platform and the
    # TypeScript MockPlatform compute it.
    mock = MockPlatform()
    mock.seed_prompt({"name": "support-agent", "text": "x", "version": 3})
    mock.seed_model({"name": "support-agent", "provider": "a", "model": "m", "version": 2})
    result = await _client(mock).agent_config.get()
    assert isinstance(result, AgentConfigFresh)
    assert (
        result.body["configVersion"]
        == "d9c00ce4922d47f69db69f500f9b906999d914a70f8587469d49b618bf87c978"
    )
