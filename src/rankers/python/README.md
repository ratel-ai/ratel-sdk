# ratel-ai-rankers-plugin

Decision-model rankers as retrieve/rerank plugins for [`ratel-ai`](https://pypi.org/project/ratel-ai/), the Ratel Python SDK.

The SDK ranks through functions you give it (`retrieve_fn`, `reranker_fn`; [ADR 0027](../../../docs/adr/0027-custom-retriever-and-reranker-functions.md)) and knows no vendor's API. This package holds the vendor clients, so the SDK stays vendor-free and a new vendor ships without an SDK release ([ADR 0028](../../../docs/adr/0028-vendor-rankers-as-plugin-packages.md)).

```bash
pip install ratel-ai ratel-ai-rankers-plugin
```

## Plugins

Each returns a `RetrieverPlugin` with `.retrieve` (for `retrieve_fn`, `method="custom"`) and `.rerank` (for `reranker_fn`). Every failure raises the SDK's `RetrieverError`. When a reranker fails with `transient=True`, the search keeps the first stage's order.

```python
from ratel_ai import ToolCatalog
from ratel_ai_rankers_plugin import ratel_jev_plugin, ratel_openai_decision_plugin

jev = ratel_jev_plugin()  # key in TYPESAFE_API_KEY
ToolCatalog(method="custom", retrieve_fn=jev.retrieve)   # Jev ranks every tool
ToolCatalog(method="bm25", reranker_fn=jev.rerank)       # Jev reranks BM25's top 50

decision = ratel_openai_decision_plugin()  # key in OPENAI_API_KEY; public beta
ToolCatalog(method="bm25", reranker_fn=decision.rerank, reranker_depth=20)
```

- `ratel_jev_plugin(url=None, api_key_env=None, model=None)`: Jev (TypeSafe AI). Defaults: `https://api.typesafe.ai`, `TYPESAFE_API_KEY`, `jev-latest`.
  - **Local model:** llama.cpp's `llama-server` has the same API for open-weight decision models, such as [vllm-d3-lite](https://huggingface.co/ggml-org/vllm-d3-lite-GGUF). Start it with all of these flags:

    ```bash
    llama-server -m vllm-d3-lite-Q8_0.gguf --host 127.0.0.1 --port 8080 \
      -c 16384 -b 16384 -ub 16384 -np 1
    ```

    ```python
    local = ratel_jev_plugin(url="http://127.0.0.1:8080")
    ToolCatalog(method="hybrid", reranker_fn=local.rerank, reranker_depth=20)
    ```

    - **Batch size:** the server must read a whole question in one batch, so `-b` and `-ub` are as large as `-c`. The default batch is too small: the server then answers with HTTP 500, and a reranker keeps the first stage's order with no error. `-np 1` gives the whole context to one question. 16,384 tokens are enough to rerank 20 candidates. For `retrieve` or a larger depth, raise `-c`, `-b` and `-ub` together.
    - **This computer:** `localhost`, a name that ends in `.localhost`, a loopback address (`127.0.0.0/8`, `::1`) and the unspecified address (`0.0.0.0`, `::`), also as IPv4-mapped IPv6 (`::ffff:127.0.0.1`). A request to one of these never goes through a proxy.
    - **Key:** this computer needs no key when you pass no `api_key_env`. Every other address needs one, also this computer's own network address. Without it, the ranking fails with `"Config"` before a request is sent. If such a server needs no key, put any text in the variable.
- `ratel_openai_decision_plugin(url=None, api_key_env=None, model=None)`: OpenAI's Decisions API (public beta). Defaults: `https://api.openai.com`, `OPENAI_API_KEY`, `gpt-6-luna`. The first plugin made emits a one-time `ExperimentalWarning`; set `RATEL_EXPERIMENTAL_SILENCE=1` to silence it. A model refusal is `code="Refused"`, which is transient.

**Privacy:** the Jev plugin sends the query and each candidate's searchable text to TypeSafe AI, or to the `url` you give. The OpenAI Decisions plugin sends them to OpenAI, or to the `url` you give. A request to a `url` of this computer does not leave this computer.

Above 150 candidates both plugins rank groups in parallel and put the group winners into one final question. Picks below probability 0.01 are dropped, except the best one.

## Writing your own plugin

The plugin contract belongs to the SDK. This package re-exports it so a plugin can import everything from one place:

```python
from ratel_ai_rankers_plugin import RankCandidate, RankedId, define_plugin

async def rank(query: str, candidates: list[RankCandidate], top_k: int) -> list[RankedId]:
    ...

my_plugin = define_plugin(retrieve=rank, rerank=rank)
```

`choice_ranker_plugin(ranker)` turns any object with a `rank(query, [(id, text)], top_k, kind)` method into a plugin.

## Layout

```
native/                    pyo3 binding to the ratel-ai-rankers crate (../core)
ratel_ai_rankers_plugin/   the plugins, the shared adapter, type stubs
tests/                     plugin tests against local vendor stand-ins
```

## Build & test

From this directory, with [`uv`](https://docs.astral.sh/uv/):

```bash
uv venv --python 3.11 .venv
uv pip install --python .venv maturin pytest pytest-asyncio ruff mypy -e ../../telemetry/python
unset CONDA_PREFIX
# The in-repo SDK, then this package; --no-deps because the SDK's version is only
# bumped at release, so the pin on the next SDK may not be met yet.
uv pip install --python .venv -e ../../sdk/python
uv pip install --python .venv --no-deps -e .
.venv/bin/ruff check . && .venv/bin/mypy ratel_ai_rankers_plugin && .venv/bin/pytest
```

Released as the `rankers-py-v*` unit (ADR-0008).
