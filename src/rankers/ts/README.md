# @ratel-ai/rankers-plugin

Decision-model rankers as retrieve/rerank plugins for [`@ratel-ai/sdk`](https://www.npmjs.com/package/@ratel-ai/sdk), the Ratel TypeScript SDK.

The SDK ranks through functions you give it (`retrieveFn`, `rerankerFn`; [ADR 0027](../../../docs/adr/0027-custom-retriever-and-reranker-functions.md)) and knows no vendor's API. This package holds the vendor clients, so the SDK stays vendor-free and a new vendor ships without an SDK release ([ADR 0028](../../../docs/adr/0028-vendor-rankers-as-plugin-packages.md)).

```bash
npm install @ratel-ai/sdk@rc @ratel-ai/rankers-plugin@rc
```

Keep the `@rc` on the SDK: this package needs `@ratel-ai/sdk` `0.13.0-rc.12` or later, npm's `latest` SDK is older until `0.13.0` ships, and npm does not check the version for you.

## Plugins

Each returns `{ retrieve, rerank }`:

- pass `retrieve` as `retrieveFn` with `method: "custom"`
- pass `rerank` as `rerankerFn`

Every failure throws the SDK's `RetrieverError`. When a reranker fails with `transient: true`, the search keeps the first stage's order.

```ts
import { ratel } from "@ratel-ai/sdk";
import { ratelJevPlugin, ratelOpenAIDecisionPlugin } from "@ratel-ai/rankers-plugin";

const jev = ratelJevPlugin();                                   // key in TYPESAFE_API_KEY
ratel({ method: "custom", retrieveFn: jev.retrieve });          // Jev ranks every tool and skill
ratel({ method: "bm25", rerankerFn: jev.rerank });              // BM25, then Jev over its top 50

const decision = ratelOpenAIDecisionPlugin();                  // key in OPENAI_API_KEY; public beta
ratel({ method: "bm25", rerankerFn: decision.rerank, rerankerDepth: 20 });
```

- **`ratelJevPlugin({ url?, apiKeyEnv?, model? })`:** Jev (TypeSafe AI).
  - Defaults: `https://api.typesafe.ai`, `TYPESAFE_API_KEY`, `jev-latest`.
  - **Local model:** llama.cpp's `llama-server` has the same API for open-weight decision models, such as [vllm-d3-lite](https://huggingface.co/ggml-org/vllm-d3-lite-GGUF). [`examples/local-decision-model-ts`](../../../examples/local-decision-model-ts/README.md) compares eight models. Start it with all of these flags:

    ```bash
    llama-server -m vllm-d3-lite-Q8_0.gguf --host 127.0.0.1 --port 8080 \
      -c 16384 -b 16384 -ub 16384 -np 1
    ```

    ```ts
    const local = ratelJevPlugin({ url: "http://127.0.0.1:8080" });
    ratel({ method: "hybrid", rerankerFn: local.rerank, rerankerDepth: 20 });
    ```

    - **Batch size:** the server must read a whole question in one batch, so `-b` and `-ub` are as large as `-c`. The default batch is too small: the server then answers with HTTP 500, and a reranker keeps the first stage's order with no error. `-np 1` gives the whole context to one question. 16,384 tokens are enough to rerank 20 candidates. For `retrieve` or a larger depth, raise `-c`, `-b` and `-ub` together.
    - **This computer:** `localhost`, a name that ends in `.localhost`, a loopback address (`127.0.0.0/8`, `::1`) and the unspecified address (`0.0.0.0`, `::`), also as IPv4-mapped IPv6 (`::ffff:127.0.0.1`). A request to one of these never goes through a proxy.
    - **Key:** this computer needs no key when you pass no `apiKeyEnv`. Every other address needs one, also this computer's own network address. Without it, the ranking fails with `"Config"` before a request is sent. If such a server needs no key, put any text in the variable.
- **`ratelOpenAIDecisionPlugin({ url?, apiKeyEnv?, model? })`:** OpenAI's Decisions API (public beta), for tools and skills, text only.
  - Defaults: `https://api.openai.com`, `OPENAI_API_KEY`, `gpt-6-luna`.
  - The first plugin made prints a one-time beta warning; set `RATEL_EXPERIMENTAL_SILENCE=1` to silence it.
- **Large catalogs:** above 150 candidates (or 80,000 characters), each plugin judges groups in parallel and puts the group winners into one final question.
- **Filtering:** picks below probability 0.01 are dropped, except the best one.
- **`RetrieverError.code`:**
  - not transient: `"Config"`, `"Unauthorized"`, `"InvalidRequest"`
  - transient: `"RateLimited"` (with `retryAfterSecs`), `"Overloaded"`, `"Timeout"`, `"Unreachable"`, `"Http"`, `"Malformed"`, `"Refused"` (OpenAI's model declined)
- **Privacy:** **the Jev plugin sends the query and each candidate's searchable text to TypeSafe AI, or to the `url` you give. The OpenAI Decisions plugin sends them to OpenAI, or to the `url` you give.** A request to a `url` of this computer does not leave this computer.

## Writing your own plugin

The plugin contract belongs to the SDK. This package re-exports it, so a plugin can import everything from one place, and the types enforce the `RankFn` signature:

```ts
import { definePlugin, type RankFn } from "@ratel-ai/rankers-plugin";

const rank: RankFn = async (query, candidates, topK) => /* … */ [];
export const myPlugin = definePlugin({ retrieve: rank, rerank: rank });
```

`choiceRankerPlugin(ranker)` turns any object with `rankAsync(query, [{ id, text }], topK, kind)` into a plugin. It maps the native rankers' errors to `RetrieverError`.

## Layout

```
native/   NAPI-RS binding to the ratel-ai-rankers crate (../core)
npm/      the five per-platform binary packages, versioned with the loader
src/      the plugins, the shared adapter, the contract re-exports
```

## Build & test

```bash
pnpm --filter @ratel-ai/sdk build             # the SDK it peers on
pnpm --filter @ratel-ai/rankers-plugin test   # builds the native addon, then vitest
```

Released as the `rankers-ts-v*` unit (ADR-0008). The loader, the five platform packages and `native/` move together.
