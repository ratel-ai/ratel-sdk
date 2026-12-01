"""The `User-Agent` that names the Python SDK to a Ratel API.

``ratel-sdk-python/<version> python/<major.minor>`` (ADR 0014 of ratel-ai/ratel). The
server records it to know which SDK versions are in use. Only requests to the Ratel
base URL carry it, never a request to another host (S3, a model provider).
"""

from __future__ import annotations

import sys
from importlib.metadata import PackageNotFoundError, version

__all__ = ["SDK_VERSION", "sdk_user_agent"]


def _installed_version() -> str:
    # The installed distribution carries the version of `pyproject.toml`, so a release
    # cannot forget to update it. A source tree that is not installed has none: the
    # server then counts the client as unknown.
    try:
        return version("ratel-ai")
    except PackageNotFoundError:
        return "unknown"


SDK_VERSION: str = _installed_version()


def sdk_user_agent() -> str:
    """``ratel-sdk-python/<version> python/<major.minor>``."""
    python = f"{sys.version_info.major}.{sys.version_info.minor}"
    return f"ratel-sdk-python/{SDK_VERSION} python/{python}"
