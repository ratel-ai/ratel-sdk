# @ratel-ai/openai-agents

The [OpenAI Agents SDK](https://www.npmjs.com/package/@openai/agents) adapter for Ratel.

## Run the agent on Ratel: `serve`, `fake`, `withRatel`

`serve(agent, { fakes })` is the entry point of an agent's image for Ratel's evals. It answers Ratel's run requests (`POST /ratel/run`) and applies each run's tool modes to the agent's function tools:

| Mode        | What answers                                                                             |
| ----------- | ---------------------------------------------------------------------------------------- |
| `simulated` | the tool's fake. With none: Ratel's simulator in a Ratel sandbox, else `no_fake`         |
| `recorded`  | the run's fixtures with the same arguments. Other arguments fail with `no_fixture`       |
| `live`      | the tool                                                                                 |

```ts
// ratel.entry.ts: the eval entry, the only file with fakes
import { fake, serve } from "@ratel-ai/openai-agents";
import { supportAgent } from "./src/agent.js";
import { refundOrder } from "./src/tools.js";

await serve(supportAgent, {
  fakes: [fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" }))],
});
```

- **`serve(agent, options)`** takes an `Agent`. Each run calls `run()` of `@openai/agents` with the run's messages, on a clone of the agent (`agent.clone`) whose tools take the run's modes and descriptions: its function tools, the tools of its `mcpServers` and the tools of the agents it hands off to (listed in `handoffs`, or through `handoff(agent)`). The output is the run's `finalOutput`. The agent's `name` is its name in the catalog; `{ agent: "name" }` sets another one. Options: `fakes`, `agent`, `port` (default `$PORT`, else 8080), `host`.
- **`fake(tool, fn)`** answers a tool in mode `simulated`. `fn` gets the tool's input, typed from its `parameters`; the output is not typed. `fake("name", fn)` fakes a tool by its name.
- **`withRatel(agent)`** returns a clone of the agent whose tools are in its Ratel catalog in production, with no fakes. The catalog goes out at the agent's first turn, and again when it changes, whether or not the model calls a tool.

The name of a tool is its `name`. A refused call (`no_fake`, `no_fixture`) answers the model with the error, as a failing tool does. Hosted tools (web search, file search, code interpreter) stay as they are: the provider runs them. Each agent it hands off to has its own catalog, under its own `name`. The package root loads no native code.
