# @ratel-ai/claude-agent-sdk

The Ratel tools hook for agents built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk)
(`@anthropic-ai/claude-agent-sdk`). It makes the agent runnable as a Ratel sandbox: each eval run
sets the mode of each tool (`simulated`, `recorded` or `live`), and the agent's tools answer in
that mode.

- `claudeAgentSdk()` is the adapter that `ratelTools()` of `@ratel-ai/sdk/tools` takes for the
  tools of an in-process MCP server (`tool()` + `createSdkMcpServer()`). You give the hook your
  tools as they are and get the same tools back: it declares them to Ratel and applies the modes
  to their calls.
- `ratelHooks()` gives `query()` the hooks that apply the modes to the tools Claude Code runs
  itself: the built-in tools (`Bash`, `Read`, `WebFetch`...) and the tools of external MCP
  servers.

Outside a sandbox run, both do nothing to the calls: the agent runs as before, in production too.

## Install

```bash
npm install @ratel-ai/claude-agent-sdk @ratel-ai/sdk @anthropic-ai/claude-agent-sdk zod
```

## Use

```ts
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { claudeAgentSdk, ratelHooks } from "@ratel-ai/claude-agent-sdk";
import { serve } from "@ratel-ai/sdk/serve";
import { ratelTools } from "@ratel-ai/sdk/tools";
import { z } from "zod";

const refundOrder = tool(
  "refund_order",
  "Refund a paid order in full.",
  { order_id: z.string() },
  async ({ order_id }) => ({ content: [{ type: "text", text: await refund(order_id) }] }),
);

async function answer(question: string) {
  const shop = createSdkMcpServer({
    name: "shop",
    tools: ratelTools([refundOrder], claudeAgentSdk(), {
      fakes: { refund_order: ({ order_id }) => ({ order_id, refunded: true }) },
    }),
  });
  let reply = "";
  for await (const message of query({
    prompt: question,
    options: { mcpServers: { shop }, hooks: ratelHooks(), allowedTools: ["mcp__shop__refund_order"] },
  })) {
    if (message.type === "result" && message.subtype === "success") reply = message.result;
  }
  return reply;
}

await serve(async ({ input }) => ({ reply: await answer(String(input.message)) }));
```

Build the tools inside the function that `serve()` runs, as above: a run can then change the
description of a tool for that run only.

A full example is in [`example/shop-agent.ts`](example/shop-agent.ts).

## The tools of an in-process MCP server: `ratelTools(tools, claudeAgentSdk(), options?)`

It returns the tools in the same shape, ready for `createSdkMcpServer({ tools })`. For each tool:

1. **Declares** its definition to Ratel: the name, the description and the JSON schema of its
   input. They go out as `ratel.catalog.definition` log events when telemetry is set up, and in
   the `declaredTools` of each run response. `declare: false` turns this off.
2. **Applies the mode** of the run to each call:
   - `simulated` answers from `options.fakes[name]`, a function of the input or a fixed value.
     With no fake, the model gets an error `no_fake` and the tool does not run.
   - `recorded` answers from the fixture of the run with the same name and arguments. With no
     fixture, the model gets an error `no_fixture`.
   - `live` runs the tool's handler.
3. **Applies the description** that a run request sets for the tool (`tools.<name>.description`).

A fake can answer with a `CallToolResult` (`{ content: [...] }`), which goes to the model as it
is, or with any other value, which goes as text (JSON for an object). `simulate()` of
`@ratel-ai/sdk/serve` makes a fake that asks Ratel's simulator. `ToolInput<typeof refundOrder>`
and `ToolOutput<typeof refundOrder>` are the types of a tool's input and answer, for a typed fake.

The name of a tool is the name it was made with (`refund_order`): use it in `ratel.yaml`, the run
request and the fixtures. The model sees it as `mcp__shop__refund_order`.

## Built-in and external tools: `ratelHooks(hooks?, options?)`

Claude Code runs its built-in tools and the tools of external MCP servers in its own process, so
no wrapper can answer them with a fake or a fixture. The `PreToolUse` hook of `ratelHooks()`
decides each call instead:

| Mode the run sets | What happens | In the run response |
| --- | --- | --- |
| `live` | The call goes ahead (your permission settings still apply). | The call, with its real result (or `tool_failed`). |
| `simulated` (the default) or `recorded` | The hook denies the call and the model reads why. | The call, with the error `not_live` (or `no_fixture` in mode `recorded`). |

So a run lets a built-in tool act only when it sets that tool to `live`:

```json
{ "tools": { "refund_order": { "mode": "simulated" }, "Read": { "mode": "live" } } }
```

The name of such a tool is the name the model sees: `Bash`, `Read`, `mcp__github__create_issue`.

The hook leaves alone:

- the tools hooked with `ratelTools(tools, claudeAgentSdk())`, which answer their own modes;
- the tools of `INTERNAL_TOOLS`, which act only inside the agent (`Agent`, `Task`, `TodoWrite`,
  `ToolSearch`, `EnterPlanMode`, `ExitPlanMode`, `Skill` and the task list tools). They always go
  ahead and are not in the run response. `options.internal` replaces this list.

Your own hooks go in the first argument and are kept, after Ratel's:
`hooks: ratelHooks({ PreToolUse: [{ matcher: "Bash", hooks: [myCheck] }] })`.

Outside a run, the hooks do nothing.

## Tests

The tests call the tool handlers and the hooks directly inside a real `serve()` run: they need no
API key. One test runs a real `query()` of the example through Claude Code. It runs only when
`ANTHROPIC_API_KEY` is set:

```bash
pnpm --filter @ratel-ai/claude-agent-sdk test
ANTHROPIC_API_KEY=... pnpm --filter @ratel-ai/claude-agent-sdk test src/query.live.test.ts
```
