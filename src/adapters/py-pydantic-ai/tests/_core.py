"""The one place the tests call the core hook, `ratel_ai.tools.ratel_tools`."""

from __future__ import annotations

import inspect
from typing import Any

from ratel_ai import tools as core

from ratel_pydantic_ai import pydantic_ai


def hook(tools: Any, **options: Any) -> Any:
    """`ratel_tools(tools, pydantic_ai, **options)`.

    The core's entry is changing in ratel-sdk #61 (the adapter becomes the second positional
    argument). Until it lands, the older core takes the adapter as `mapping=`.
    """
    entry: Any = core.ratel_tools
    if "mapping" in inspect.signature(entry).parameters:
        return entry(tools, mapping=pydantic_ai, **options)
    return entry(tools, pydantic_ai, **options)
