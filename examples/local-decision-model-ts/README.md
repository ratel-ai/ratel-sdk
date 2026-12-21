# `examples/local-decision-model-ts` — a decision model on this computer

This example ranks tools with an open-weight decision model that runs on this computer. llama.cpp's `llama-server` has the same `POST /v1/systemone` API as Jev, so `ratelJevPlugin({ url })` from [`@ratel-ai/rankers-plugin`](../../src/rankers/ts/README.md) works with it. A server on this computer needs no key.

```ts
const local = ratelJevPlugin({ url: "http://127.0.0.1:8080" });
new ToolCatalog({ method: "hybrid", embedding, rerankerFn: local.rerank, rerankerDepth: 20 });
```

It is also a benchmark: 106 hand-written requests over the 451 tools that [Beluga](https://github.com/beluga-labs/beluga) keeps out of an agent's context. The data in `data/` comes from Beluga and has no private content. It is under Beluga's MIT license: see [`data/LICENSE`](data/LICENSE).

## Run

You need `llama-server` (`brew install llama.cpp`, version 1.1.1 or later), the embedding model and one decision model:

```bash
mkdir -p models/bge-small-en-v1.5/1_Pooling
for f in config.json tokenizer.json model.safetensors 1_Pooling/config.json; do
  curl -fL -o models/bge-small-en-v1.5/$f https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/main/$f
done
curl -fL -o models/vllm-d3-lite-Q8_0.gguf https://huggingface.co/ggml-org/vllm-d3-lite-GGUF/resolve/main/vllm-d3-lite-Q8_0.gguf

pnpm install && pnpm -F @ratel-ai/example-local-decision-model build:deps
pnpm -F @ratel-ai/example-local-decision-model start \
  --embedding "$PWD/models/bge-small-en-v1.5" --model "$PWD/models/vllm-d3-lite-Q8_0.gguf"
```

The command starts `llama-server` on a free loopback port in offline mode, ranks every request, prints the table and stops the server. Ctrl+C, `kill` and a closed terminal also stop the server.

To use a server that you start yourself, pass its `--url`:

```bash
llama-server -m models/vllm-d3-lite-Q8_0.gguf --host 127.0.0.1 --port 8080 \
  -c 16384 -b 16384 -ub 16384 -np 1

pnpm -F @ratel-ai/example-local-decision-model start \
  --embedding "$PWD/models/bge-small-en-v1.5" --url http://127.0.0.1:8080
```

Give all of `-c`, `-b`, `-ub` and `-np`. The server must read a whole question in one batch, and its default batch is too small. It then answers with HTTP 500, and the search keeps the first stage's order with no error. The benchmark prints `… failed` in that row. `-np 1` gives the whole context to one question. 16,384 tokens are enough for 20 candidates: for a larger depth, raise `-c`, `-b` and `-ub` together.

| Option | Meaning |
|---|---|
| `--model <file.gguf>` | A decision model. Repeat it to compare models. |
| `--url <url>` | A decision model on a server that already runs. Its row has no file size and no memory. |
| `--embedding <dir>` | The embedding model for semantic and hybrid. |
| `--depth <n>` | How many first-stage candidates the model reads (default 20). Repeat it to compare. |
| `--first bm25\|semantic\|hybrid` | The first stage (default `hybrid`). |
| `--plain` | Also run `src/rank-fn.ts`, the same request as a plain `RankFn` with no native addon. |
| `--server <path>` | The `llama-server` binary. |
| `--json <file>` | Also write the rows as JSON. |

## Results

Apple M5 Pro, 64 GB, macOS, llama.cpp b12977 (1.1.1) on the GPU. One search at a time. One request is 0.9 points. Memory is the peak resident memory of `llama-server`, or of the Node process for the first three rows. Four requests ask for a tool that a client always lists: they count as found for every ranker.

| Ranker | License | File | Top-1 | Top-5 | Median | p95 | Memory |
|---|---|---|---|---|---|---|---|
| BM25 | | | 54% | 76% | <1 ms | <1 ms | 0.3 GB |
| Semantic (bge-small-en-v1.5) | MIT | 133 MB | 72% | 90% | 22 ms | 28 ms | 0.3 GB |
| Hybrid | MIT | 133 MB | 69% | 91% | 23 ms | 28 ms | 0.3 GB |
| Hybrid 20 → Laya-Q8_0 | Apache-2.0 | 449 MB | 52% | 89% | 46 ms | 54 ms | 0.6 GB |
| Hybrid 20 → Kev-0.8B-Q8_0 | Apache-2.0 | 812 MB | 52% | 80% | 164 ms | 351 ms | 3.5 GB |
| Hybrid 20 → vllm-d3-edge-Q8_0 | Apache-2.0 | 806 MB | 75% | 93% | 93 ms | 175 ms | 1.2 GB |
| **Hybrid 20 → vllm-d3-lite-Q8_0** | Apache-2.0 | 1,082 MB | 87% | 96% | 158 ms | 301 ms | 1.5 GB |
| Hybrid 20 → d1-2B-Q4_K_M | LFM 1.0 | 1,100 MB | 97% | 97% | 281 ms | 594 ms | 1.3 GB |
| Hybrid 20 → vllm-d3-nano-Q8_0 | Apache-2.0 | 2,552 MB | 92% | 95% | 367 ms | 783 ms | 3.0 GB |
| Hybrid 20 → Kev-4B-Q4_K_M | Apache-2.0 | 3,033 MB | 80% | 94% | 764 ms | 1,682 ms | 6.1 GB |
| Hybrid 20 → Clef-Flash-Q4_K_M | Apache-2.0 | 6,733 MB | 92% | 97% | 1,720 ms | 3,313 ms | 7.0 GB |

- **Default: `vllm-d3-lite-Q8_0`.** It is small, and anyone may use it.
- **Best accuracy: `d1-2B-Q4_K_M`.** Its LFM 1.0 license does not allow commercial use by a company with a yearly revenue of 10 million US dollars or more. Show that to the person before they choose it.
- **Not every decision model helps.** Laya and Kev-0.8B rank worse than the first stage alone.
- **The first stage matters.** With BM25 in front, `vllm-d3-lite` gets 77% and `d1-2B` gets 83%: a reranker cannot find a tool that the first stage did not return.

The set is small and in English, and the depth was compared on the same requests. Measure on your own tools before you rely on the exact numbers.
