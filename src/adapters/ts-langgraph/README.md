# @ratel-ai/langgraph

The [LangGraph](https://www.npmjs.com/package/@langchain/langgraph) and LangChain adapter for Ratel.

## Ratel sandboxes: `sandboxTools` (`@ratel-ai/langgraph/serve`)

Run a LangGraph agent as a Ratel sandbox, with the tool modes of each run. `sandboxTools` wraps
each LangChain tool (`tool(fn, …)`, `DynamicStructuredTool`, a `StructuredTool` class) and keeps
its class. The schema still checks the input first:

| Mode        | What answers                                                                   |
| ----------- | ------------------------------------------------------------------------------ |
| `simulated` | the fake of the tool. With no fake the call fails with `no_fake`               |
| `recorded`  | the fixtures of the run with the same arguments. Other arguments fail with `no_fixture` |
| `live`      | the tool                                                                       |

```ts
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { serve } from "@ratel-ai/sdk/serve";
import { sandboxTools } from "@ratel-ai/langgraph/serve";

serve(async ({ input }) => {
  const agent = createReactAgent({
    llm,
    tools: sandboxTools([lookupOrder, refundOrder], {
      fakes: { refund_order: ({ order_id }) => ({ order_id, status: "refunded" }) },
    }),
  });
  const { messages } = await agent.invoke({
    messages: [{ role: "user", content: (input as { message: string }).message }],
  });
  return { reply: messages.at(-1)?.content };
});
```

The name of a tool in the run is its `name`. A `ToolNode` gives the model the error of a refused
call (`no_fake`, `no_fixture`), as for any failing tool. Outside a run, the tools run as before.
`npx @ratel-ai/cli init` writes this entry (`ratel.serve.ts`), `ratel.yaml` and the Dockerfile.
