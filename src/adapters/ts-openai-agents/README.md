# @ratel-ai/openai-agents

The [OpenAI Agents SDK](https://www.npmjs.com/package/@openai/agents) adapter for Ratel.

## Ratel sandboxes: `sandboxTools` (`@ratel-ai/openai-agents/serve`)

Run an agent as a Ratel sandbox, with the tool modes of each run. `sandboxTools` wraps the
`invoke` of each function tool:

| Mode        | What answers                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------- |
| `simulated` | the fake of the tool. With no fake the model gets an error with the code `no_fake`            |
| `recorded`  | the fixtures of the run with the same arguments. Other arguments give the model `no_fixture`  |
| `live`      | the tool                                                                                     |

```ts
import { Agent, run } from "@openai/agents";
import { recordUsage, serve } from "@ratel-ai/sdk/serve";
import { sandboxTools } from "@ratel-ai/openai-agents/serve";

serve(async ({ input }) => {
  const agent = new Agent({
    name: "support",
    instructions,
    tools: sandboxTools([lookupOrder, refundOrder], {
      fakes: { refund_order: ({ order_id }) => ({ order_id, status: "refunded" }) },
    }),
  });
  const result = await run(agent, (input as { message: string }).message);
  const usage = result.state.usage;
  recordUsage({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
  return { reply: result.finalOutput };
});
```

The name of a tool in the run is its `name`. Each call goes in the run response with its mode.
Hosted tools (web search, file search, code interpreter) stay as they are: the provider runs them.
Outside a run, the tools run as before. `npx @ratel-ai/cli init` writes this entry (`ratel.serve.ts`),
`ratel.yaml` and the Dockerfile.
