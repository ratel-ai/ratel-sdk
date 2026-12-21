"""The Jev plugin (ADR-0027, ADR-0028).

Jev (TypeSafe AI) wrapped into the ranking functions a catalog takes,
``retrieve_fn`` and ``reranker_fn``. Search knows only those functions; Jev's
request format lives in the native ranker, so a change to Jev's interface
never reaches the SDK.
"""

from __future__ import annotations

from ratel_ai import RetrieverPlugin

from ._adapter import choice_ranker_plugin, native_ranker

__all__ = ["ratel_jev_plugin"]


def ratel_jev_plugin(
    url: str | None = None,
    api_key_env: str | None = None,
    model: str | None = None,
) -> RetrieverPlugin:
    """Jev as a ranker or reranker (ADR-0027).

    The query and each candidate's searchable text are sent to Jev, or to
    ``url``; every failure raises a `RetrieverError` whose ``transient`` flag
    decides whether a reranker falls back to the first stage's order.
    **Experimental** — may change without a major version bump.

    Args:
        url: base URL of a server with Jev's API; ``/v1/systemone`` is appended.
            Default ``https://api.typesafe.ai``. llama.cpp's ``llama-server`` has
            this API for open-weight decision models (``http://127.0.0.1:8080``).
            A request to this computer (``localhost``, ``*.localhost``, a loopback or
            unspecified address) never goes through a proxy.
        api_key_env: environment variable holding the Jev key, read at call
            time. Default ``TYPESAFE_API_KEY``. With a ``url`` of this computer the
            default variable may be unset: the request then carries no key.
        model: Jev model. Default ``"jev-latest"``.

    Example::

        jev = ratel_jev_plugin()
        ToolCatalog(method="custom", retrieve_fn=jev.retrieve)   # Jev ranks every tool
        ToolCatalog(method="bm25", reranker_fn=jev.rerank)       # Jev reranks BM25's top 50
    """
    return choice_ranker_plugin(native_ranker("jev", url, api_key_env, model))
