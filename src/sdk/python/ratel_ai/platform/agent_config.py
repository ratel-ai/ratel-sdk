"""The pull of the published prompts and models (protocol/agent-config/v1, experimental preview).

The port of ``agent-config.ts``. Most agents read them through
``ratel(platform={"experimental_agent_config": True})`` instead.
"""

from __future__ import annotations

import math
from typing import Any

from .errors import PlatformError
from .transport import PlatformHttpClient
from .types import (
    AgentConfigFresh,
    AgentConfigModel,
    AgentConfigNotModified,
    AgentConfigPrompt,
    AgentConfigResponse,
    AgentConfigResult,
    AgentConfigSettingValue,
)

__all__ = ["AgentConfigClient", "parse_agent_config_response"]


class AgentConfigClient:
    """Read the published prompts and models with a conditional GET (Bearer project key)."""

    def __init__(self, http: PlatformHttpClient) -> None:
        """Create the client on a shared `PlatformHttpClient`."""
        self._http = http

    async def get(self, *, if_none_match: str | None = None) -> AgentConfigResult:
        """Read the published prompts and models, or learn that the cached copy is current.

        Args:
            if_none_match: The ``etag`` of the cached copy. Sent as ``If-None-Match``.

        Returns:
            `AgentConfigFresh` with the ``etag`` and the checked body, or
            `AgentConfigNotModified` on a 304 (keep the cached copy).

        Raises:
            PlatformError: A refusal (``not_found`` when the feature is off for the
                project), a network failure, or a body this SDK cannot read
                (``server_error``).
        """
        headers = {"if-none-match": if_none_match} if if_none_match else {}
        response = await self._http.request(
            "GET", "/agent-config", headers=headers, accept_statuses=(304,)
        )
        if response.status == 304:
            return AgentConfigNotModified()
        try:
            body = parse_agent_config_response(response.json)
        except TypeError as error:
            raise PlatformError(
                f"Ratel Platform sent an agent config this SDK cannot read: {error}",
                status=response.status,
                code="server_error",
            ) from error
        return AgentConfigFresh(etag=response.headers.get("etag"), body=body)


def parse_agent_config_response(value: Any) -> AgentConfigResponse:
    """Check a ``GET /agent-config`` body and keep only the fields this SDK knows.

    The contract grows by new fields, which a client ignores.

    Args:
        value: The parsed JSON body.

    Returns:
        The body, with the known fields only.

    Raises:
        TypeError: A field the SDK reads is missing or has the wrong type.
    """
    body = _record(value, "the body")
    return {
        "configVersion": _string(body.get("configVersion"), "configVersion"),
        "prompts": [
            _prompt(item, f"prompts[{i}]")
            for i, item in enumerate(_list(body.get("prompts"), "prompts"))
        ],
        "models": [
            _model(item, f"models[{i}]")
            for i, item in enumerate(_list(body.get("models"), "models"))
        ],
    }


def _prompt(value: Any, at: str) -> AgentConfigPrompt:
    item = _record(value, at)
    return {
        "id": _name(item.get("id"), f"{at}.id"),
        "name": _name(item.get("name"), f"{at}.name"),
        "description": _string(item.get("description"), f"{at}.description"),
        "text": _string(item.get("text"), f"{at}.text"),
        "variables": [
            _string(v, f"{at}.variables[{i}]")
            for i, v in enumerate(_list(item.get("variables"), f"{at}.variables"))
        ],
        "version": _version(item.get("version"), f"{at}.version"),
    }


def _model(value: Any, at: str) -> AgentConfigModel:
    item = _record(value, at)
    settings = _record(item.get("settings"), f"{at}.settings")
    return {
        "id": _name(item.get("id"), f"{at}.id"),
        "name": _name(item.get("name"), f"{at}.name"),
        "description": _string(item.get("description"), f"{at}.description"),
        "provider": _name(item.get("provider"), f"{at}.provider"),
        "model": _name(item.get("model"), f"{at}.model"),
        "settings": {
            str(key): _setting(setting, f"{at}.settings.{key}") for key, setting in settings.items()
        },
        "version": _version(item.get("version"), f"{at}.version"),
    }


def _record(value: Any, at: str) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    raise TypeError(f"{at} must be an object")


def _list(value: Any, at: str) -> list[Any]:
    if isinstance(value, list):
        return value
    raise TypeError(f"{at} must be an array")


def _string(value: Any, at: str) -> str:
    if isinstance(value, str):
        return value
    raise TypeError(f"{at} must be a string")


def _name(value: Any, at: str) -> str:
    """A string that is not empty: a name, a provider or a model id."""
    if isinstance(value, str) and value:
        return value
    raise TypeError(f"{at} must be a string that is not empty")


def _version(value: Any, at: str) -> int:
    # JSON has one number type: `3.0` is the integer 3, as JavaScript reads it.
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, int) and not isinstance(value, bool) and value >= 1:
        return value
    raise TypeError(f"{at} must be an integer of 1 or more")


def _setting(value: Any, at: str) -> AgentConfigSettingValue:
    if isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    raise TypeError(f"{at} must be a number, a string or a boolean")
