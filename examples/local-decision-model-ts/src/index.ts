// Ranks 106 hand-written requests over Beluga's 451 hidden tools, on this
// computer only: BM25, semantic and hybrid, then each local decision model as a
// reranker of the first stage's top candidates.
//
//   pnpm start --embedding <dir> --model <a.gguf> [--model <b.gguf>] [--server <llama-server>]
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { ratelJevPlugin } from "@ratel-ai/rankers-plugin";
import { type ExecutableTool, type RankFn, ToolCatalog } from "@ratel-ai/sdk";
import { localRankFn } from "./rank-fn.js";
import { startServer } from "./server.js";

interface Intent {
  q: string;
  gold: string[];
  kind: string;
}

interface Row {
  ranker: string;
  top1: number;
  top5: number;
  paraphraseTop1: number;
  medianMs: number;
  p95Ms: number;
  fileMb?: number;
  memoryMb?: number;
  error?: string;
}

const TOP_K = 5;
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

const { values } = parseArgs({
  options: {
    model: { type: "string", multiple: true, default: [] },
    embedding: { type: "string" },
    server: { type: "string", default: "llama-server" },
    url: { type: "string" },
    depth: { type: "string", multiple: true, default: ["20"] },
    first: { type: "string", default: "hybrid" },
    plain: { type: "boolean", default: false },
    json: { type: "string" },
  },
});

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`../data/${name}`, import.meta.url), "utf8"));
const intents = read("intents.json") as Intent[];
const catalogData = read("beluga-tools.json") as {
  listed: string[];
  tools: Pick<ExecutableTool, "name" | "description" | "inputSchema">[];
};
// A tool the client always lists needs no search: it counts as found at rank 1
// for every ranker, as in Beluga's own benchmark.
const listed = new Set(catalogData.listed);
const tools: ExecutableTool[] = catalogData.tools.map((t) => ({
  ...t,
  id: t.name,
  outputSchema: {},
  execute: async () => "not run",
}));
const first = values.first as "bm25" | "semantic" | "hybrid";
const embedding =
  first !== "bm25" && values.embedding
    ? { local: values.embedding, queryPrefix: BGE_QUERY_PREFIX }
    : undefined;
if (!embedding && first !== "bm25") {
  throw new Error("--embedding <bge-small-en-v1.5 directory> is needed, or use --first bm25");
}

const rows: Row[] = [];
// A reranker that fails for a passing reason keeps the first stage's order, so
// the search looks fine. The benchmark must not hide that.
let fallbacks: string[] = [];
// One catalog for every row, so the tools are embedded once. The reranker under
// test is swapped in here.
let rank: RankFn = async () => [];
const depths = values.depth.map(Number);
const catalog = new ToolCatalog({
  method: first,
  ...(embedding ? { embedding } : {}),
  rerankerFn: async (...args) => {
    try {
      return await rank(...args);
    } catch (e) {
      fallbacks.push(e instanceof Error ? e.message : String(e));
      throw e;
    }
  },
  rerankerDepth: Math.max(...depths),
});
await catalog.register(tools);
console.log(`${tools.length} tools, ${intents.length} requests\n`);
console.log(
  "| Ranker | Top-1 | Top-5 | Top-1, paraphrased | Median ms | p95 ms | File MB | Peak memory MB |",
);
console.log("|---|---|---|---|---|---|---|---|");

for (const method of ["bm25", ...(embedding ? ["semantic", "hybrid"] : [])] as (typeof first)[]) {
  const row = await measure(method, (q) =>
    catalog.searchAsync(q, TOP_K, { method, reranker: null }),
  );
  report({ ...row, memoryMb: process.memoryUsage().rss / 1e6 });
}

for (const model of values.model) {
  const fileMb = statSync(model).size / 1e6;
  const server = await startServer(values.server, model);
  try {
    await measureModel(basename(model, ".gguf"), server.url, () => ({
      fileMb,
      memoryMb: server.peakMemory() / 1e6 || undefined,
    }));
  } finally {
    await server.close();
  }
}
if (values.url) await measureModel(values.url, values.url, () => ({}));

if (values.json) writeFileSync(values.json, `${JSON.stringify(rows, null, 2)}\n`);

/** Add the rows of the decision model that answers at `url`. */
async function measureModel(
  name: string,
  url: string,
  size: () => Pick<Row, "fileMb" | "memoryMb">,
): Promise<void> {
  const plugin = ratelJevPlugin({ url });
  const add = async (label: string, fn: RankFn, depth: number) => {
    rank = (query, candidates, topK) => fn(query, candidates.slice(0, depth), topK);
    const row = await measure(`${first} ${depth} → ${label}`, (q) => catalog.searchAsync(q, TOP_K));
    report({ ...row, ...size() });
  };
  for (const depth of depths) {
    await add(name, plugin.rerank, depth);
    if (values.plain) await add(`${name} (plain RankFn)`, localRankFn(url), depth);
  }
}

/** Keep `r` and print it as a table row. */
function report(r: Row): void {
  rows.push(r);
  const n = (value: number | undefined) => (value === undefined ? "" : value.toFixed(0));
  const cells = [r.ranker, `${n(r.top1)}%`, `${n(r.top5)}%`, `${n(r.paraphraseTop1)}%`];
  cells.push(n(r.medianMs), n(r.p95Ms), n(r.fileMb), n(r.memoryMb));
  console.log(`| ${cells.join(" | ")} |${r.error ? ` ${r.error}` : ""}`);
}

/** Accuracy and time of `search` over every request, after one warm-up search. */
async function measure(
  ranker: string,
  search: (q: string) => Promise<{ toolId: string }[]>,
): Promise<Row> {
  const ms: number[] = [];
  let [top1, top5, paraphraseTop1] = [0, 0, 0];
  const failures: string[] = [];
  await search("warm up").catch(() => {});
  fallbacks = [];
  for (const { q, gold, kind } of intents) {
    let ids = gold.filter((id) => listed.has(id));
    if (ids.length === 0) {
      const started = performance.now();
      try {
        ids = (await search(q)).map((hit) => hit.toolId);
      } catch (e) {
        failures.push(e instanceof Error ? e.message : String(e));
      }
      ms.push(performance.now() - started);
    }
    const hit = gold.includes(ids[0] ?? "");
    if (hit) top1++;
    if (hit && kind.endsWith("para")) paraphraseTop1++;
    if (ids.some((id) => gold.includes(id))) top5++;
  }
  const errors = fallbacks.length > 0 ? fallbacks : failures;
  ms.sort((a, b) => a - b);
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))] ?? 0;
  const paraphrased = intents.filter((i) => i.kind.endsWith("para")).length;
  return {
    ranker,
    top1: (100 * top1) / intents.length,
    top5: (100 * top5) / intents.length,
    paraphraseTop1: (100 * paraphraseTop1) / paraphrased,
    medianMs: at(0.5),
    p95Ms: at(0.95),
    ...(errors.length > 0 ? { error: `${errors.length} failed: ${errors[0]?.slice(0, 160)}` } : {}),
  };
}
