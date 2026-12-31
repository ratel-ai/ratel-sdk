# @ratel-ai/langgraph

The [LangGraph](https://www.npmjs.com/package/@langchain/langgraph) and LangChain adapter for Ratel.

## Run the agent on Ratel: `serve`, `fake`, `withRatel`

`serve(graph, { fakes })` is the entry point of an agent's image for Ratel's evals. It answers Ratel's run requests (`POST /ratel/run`). The graph's tools come together in the list the code gives `bindTools` and `ToolNode` (or `createReactAgent`), so `withRatel(tools, { agent })` wraps that list, and each tool applies the run's mode:

| Mode        | What answers                                                                             |
| ----------- | ---------------------------------------------------------------------------------------- |
| `simulated` | the tool's fake. With none: Ratel's simulator in a Ratel sandbox, else `no_fake`         |
| `recorded`  | the run's fixtures with the same arguments. Other arguments fail with `no_fixture`       |
| `live`      | the tool                                                                                 |

```ts
// ratel.entry.ts: the eval entry, the only file with fakes
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { fake, serve, withRatel } from "@ratel-ai/langgraph";
import { lookupOrder, refundOrder } from "./src/tools.js";

const tools = withRatel([lookupOrder, refundOrder], { agent: "support" });
await serve(createReactAgent({ llm, tools }), {
  fakes: [fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" }))],
});
```

- **`serve(graph, options)`** takes a compiled graph. Each run calls `graph.invoke({ messages })` with the run's messages; the output is the content of the last message. Options: `fakes`, `port` (default `$PORT`, else 8080), `host`. After each run, it waits for the LangSmith traces of the run.
- **`withRatel(tools, { agent })`** wraps a list of LangChain tools (`tool(fn, …)`, `DynamicStructuredTool`, a `StructuredTool` class, tools of `@langchain/mcp-adapters`) and keeps each one's class. The schema still checks the input first. The tools go in the agent's catalog at the first call of one of them, and again when it changes. Outside a run, the tools run as before.
- **`fake(tool, fn)`** answers a tool in mode `simulated`, typed from the tool's `schema` and what it returns. `fake("name", fn)` fakes a tool by its name.

The name of a tool is its `name`. A `ToolNode` gives the model the error of a refused call (`no_fake`, `no_fixture`), as for any failing tool. The tools are wrapped once, before the run, so a run cannot change their descriptions: a run that sets a description other than the tool's own fails with `override_unsupported` before any tool runs. The run lists the graph's tools in `declaredTools` when it starts, even when the model calls none. A tool with `responseFormat: "content_and_artifact"` (as `@langchain/mcp-adapters` makes them) gives the model a fake's or a fixture's plain value as one text block: a string as it is, another value as JSON. The package root loads no native code.
