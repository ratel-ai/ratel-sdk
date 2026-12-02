# @ratel-ai/claude-agent-sdk

Ratel for agents built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk)
(`@anthropic-ai/claude-agent-sdk`). It makes the agent runnable as a Ratel sandbox: each eval run
sets the mode of each tool (`simulated`, `recorded` or `live`), and the agent's tools answer in
that mode.

- `tool()` is the Claude Agent SDK's `tool()` plus a typed `fake`, for the tools of an
  in-process MCP server (`createSdkMcpServer`).
- `claudeAgentSdk()` is the adapter for `ratelTools()` of `@ratel-ai/sdk/tools`, for in-process
  tools that you did not make with this `tool()`.
- `ratelHooks()` gives `query()` the hooks for the tools that Claude Code runs itself: the
  built-in tools (`Bash`, `Read`, `WebFetch`...) and the tools of external MCP servers. These
  cannot be faked: in a run they go ahead in mode `live` and are denied in any other mode.

Outside a sandbox run, nothing changes: the agent runs as before, in production too.

## Install

```bash
npm install @ratel-ai/claude-agent-sdk @ratel-ai/sdk @anthropic-ai/claude-agent-sdk zod
```

## Use

Swap one import, and give each tool a `fake`:

```ts
import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import { ratelHooks, tool } from "@ratel-ai/claude-agent-sdk"; // was: tool from "@anthropic-ai/claude-agent-sdk"
import { serve } from "@ratel-ai/sdk/serve";
import { z } from "zod";

const refundOrder = tool(
  "refund_order",
  "Refund a paid order in full.",
  { order_id: z.string() },
  async ({ order_id }) => ({ content: [{ type: "text", text: await refund(order_id) }] }),
  { fake: ({ order_id }) => ({ content: [{ type: "text", text: `refunded ${order_id}` }] }) },
);

async function answer(question: string) {
  const shop = createSdkMcpServer({ name: "shop", tools: [refundOrder] });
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

Build the server inside the function that `serve()` runs, as above: `createSdkMcpServer()` copies
each tool's description, and a run's description reaches the model only through a server built in
that run.

A full example is in [`example/shop-agent.ts`](example/shop-agent.ts).

## `tool(name, description, inputSchema, handler, extras?)`

The arguments and the result are those of the Claude Agent SDK's `tool()`. `extras` takes the
SDK's own options (`annotations`, `searchHint`, `alwaysLoad`) and one more, `fake`:

- a function of the tool's input that returns a `CallToolResult`, or a promise of one;
- or a `CallToolResult` itself;
- or `simulate()` of `@ratel-ai/sdk/serve`, which asks Ratel's simulator.

The input and the answer of `fake` follow the tool: a fake of the wrong shape does not compile.

The tool:

1. **Declares** its definition to Ratel: the name, the description and the JSON schema of its
   input. They go out as `ratel.catalog.definition` log events when telemetry is set up, and in
   the `declaredTools` of each run response.
2. **Applies the mode** of the run to each call:
   - `simulated` answers from `fake`. With no fake, the model gets an error `no_fake` and the
     handler does not run.
   - `recorded` answers from the fixture of the run with the same name and arguments. With no
     fixture, the model gets an error `no_fixture`.
   - `live` runs the handler.
3. **Applies the description** that a run request sets for the tool (`tools.<name>.description`).

The name of a tool is the name it was made with (`refund_order`): use it in `ratel.yaml`, the run
request and the fixtures. The model sees it as `mcp__shop__refund_order`.

## Tools you did not make: `ratelTools(tools, claudeAgentSdk(), { fakes })`

For in-process tools that come from somewhere else (a package, a generator), pass them as they are
to `ratelTools()` of `@ratel-ai/sdk/tools` with this adapter. You get the same tools back, with
the same behaviour as `tool()`; `fakes` is keyed by tool name.

```ts
import { ratelTools } from "@ratel-ai/sdk/tools";
import { claudeAgentSdk } from "@ratel-ai/claude-agent-sdk";

const tools = ratelTools(shopTools, claudeAgentSdk(), {
  fakes: { refund_order: { content: [{ type: "text", text: "refunded" }] } },
});
const shop = createSdkMcpServer({ name: "shop", tools });
```

A fake given here can also answer with any value that is not a `CallToolResult`: it goes to the
model as text (JSON for an object).

## Built-in and external tools: `ratelHooks(hooks?, options?)`

Claude Code runs its built-in tools and the tools of external MCP servers (`mcp__github__…`) in
its own process. They cannot take a fake or a fixture: a hook can only let a call go ahead or deny
it. The `PreToolUse` hook of `ratelHooks()` decides each call:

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

- the tools made with `tool()` or hooked with `ratelTools(tools, claudeAgentSdk())`, which answer
  their own modes;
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
