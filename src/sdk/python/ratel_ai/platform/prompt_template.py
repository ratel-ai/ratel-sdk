"""The ``{{name}}`` variables of a prompt (protocol/agent-config/v1).

The port of ``prompt-template.ts``. The platform previews a prompt by the same rule,
and ``agent-config-vectors.json`` pins it for both SDKs.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass

__all__ = ["RenderedPrompt", "prompt_variables", "render_prompt"]

# The white space of a JavaScript `\s`, so both SDKs and the platform read the same names.
_JS_SPACE = "[\t\n\v\f\r    -     　﻿]"
#: ``{{name}}`` with optional white space inside the braces; a name is a letter or ``_``,
#: then letters, digits or ``_`` (ASCII only).
_VARIABLE = re.compile(r"\{\{" + _JS_SPACE + r"*([A-Za-z_][A-Za-z0-9_]*)" + _JS_SPACE + r"*\}\}")


@dataclass(frozen=True)
class RenderedPrompt:
    """A prompt text with its variables filled.

    Attributes:
        text: The text with each variable that has a value replaced by it.
        missing: Each variable without a value, one time, in the order it first appears.
    """

    text: str
    missing: tuple[str, ...]


def prompt_variables(text: str) -> list[str]:
    """Return each variable of ``text``, one time, in the order it first appears.

    Args:
        text: The prompt text.

    Returns:
        The variable names.
    """
    return list(dict.fromkeys(match.group(1) for match in _VARIABLE.finditer(text)))


def render_prompt(text: str, values: Mapping[str, str]) -> RenderedPrompt:
    """Replace each variable of ``text`` that has a value by the value, as it is.

    A value is never read as a template again. A variable without a value stays
    as written and is listed in ``missing``. Values with no variable are ignored.

    Args:
        text: The prompt text.
        values: The value of each variable.

    Returns:
        The rendered text and the missing variables.
    """
    missing: dict[str, None] = {}

    def fill(match: re.Match[str]) -> str:
        name = match.group(1)
        value = values.get(name)
        if value is not None:
            return value
        missing[name] = None
        return match.group(0)

    return RenderedPrompt(text=_VARIABLE.sub(fill, text), missing=tuple(missing))
