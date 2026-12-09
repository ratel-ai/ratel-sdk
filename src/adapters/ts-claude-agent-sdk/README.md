# @ratel-ai/claude-agent-sdk

Ratel for agents built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk)
(`@anthropic-ai/claude-agent-sdk`). It makes the agent runnable as a Ratel sandbox: each eval run
sets the mode of each tool (`simulated`, `recorded` or `live`), and the agent's tools answer in
that mode.

- `serve(options, { agent, fakes })` serves the agent on Ratel's run contract. Each run calls
  `query({ prompt, options })` with the run's input.
- `withRatel(options, { agent })` gives the agent's options the same tools and hooks for
  production. The tools go in the agent's Ratel catalog.
- `fake(tool, fn)` answers a tool of an in-process MCP server in mode `simulated`, typed from the
  tool.
- `ratelHooks()` and `INTERNAL_TOOLS` cover the tools that Claude Code runs itself: the built-in
  tools (`Bash`, `Read`, `WebFetch`...) and the tools of external MCP servers. These cannot be
  faked: in a run they go ahead in mode `live` and are denied in any other mode. `serve` and
  `withRatel` add these hooks for you.

Outside a sandbox run, nothing changes: the agent runs as before.

## Install

```bash
npm install @ratel-ai/claude-agent-sdk @ratel-ai/sdk @anthropic-ai/claude-agent-sdk zod
```

## Use

The agent is its `query()` options. Its own tools are on an in-process MCP server:

```ts
// shop-agent.ts
import { createSdkMcpServer, type Options, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { withRatel } from "@ratel-ai/claude-agent-sdk";
import { z } from "zod";

export const refundOrder = tool(
  "refund_order",
  "Refund a paid order in full.",
  { order_id: z.string() },
  async ({ order_id }) => ({ content: [{ type: "text", text: await refund(order_id) }] }),
);

export const options: Options = {
  mcpServers: { shop: createSdkMcpServer({ name: "shop", tools: [refundOrder] }) },
  allowedTools: ["mcp__shop__refund_order"],
};

// In production:
const production = withRatel(options, { agent: "shop-support" });
for await (const message of query({ prompt, options: production })) {
  // ...
}
```

The eval entry serves the same options, with a fake for each tool:

```ts
// sandbox.ts
import { fake, serve } from "@ratel-ai/claude-agent-sdk";
import { options, refundOrder } from "./shop-agent.js";

await serve(options, {
  agent: "shop-support",
  fakes: [
    fake(refundOrder, ({ order_id }) => ({
      content: [{ type: "text", text: `refunded ${order_id}` }],
    })),
  ],
});
```

A full example is in [`example/shop-agent.ts`](example/shop-agent.ts) and
[`example/sandbox.ts`](example/sandbox.ts).

## `serve(options, serveOptions?)`

It serves `POST /ratel/run` (see `serve` of `@ratel-ai/sdk/serve`). For each run it:

1. Turns the input into the prompt of `query()`. The input is `{ message }`, a string, or
   `{ messages: [{ role, content }] }`. User messages make the prompt. System messages are added
   to `options.systemPrompt`. An input with assistant or tool messages fails with the code
   `invalid_input`.
2. Wraps the tools of each in-process MCP server (`createSdkMcpServer()`) for this run. The
   agent's own servers do not change.
3. Adds `ratelHooks()` to `options.hooks`. Your own hooks stay, after Ratel's.
4. Calls `query()` and answers with the result: its text, or its `structured_output` when
   `options.outputFormat` is set. The usage and the cost go in the run response. A result with an
   error (`error_max_turns`..., or `is_error` as an API error gives) fails the run.

`serveOptions`:

| Option | What it does |
| --- | --- |
| `agent` | The agent's name in its Ratel catalog. |
| `fakes` | Fakes from `fake()`, for the tools in mode `simulated`. |
| `port`, `host`, `secrets`, `maxBodyBytes` | As in `serve` of `@ratel-ai/sdk/serve`. |

### The tools of in-process MCP servers

Each tool of an in-process server answers in the mode of the run:

- `simulated` answers from its fake. With no fake, the model gets an error `no_fake` and the
  handler does not run. In Ratel's run container (`RATEL_SECRET_NAMES` defined, also when
  empty, and `RATEL_BASE_URL` set), Ratel's simulator answers instead. A local run with
  `RATEL_BASE_URL` and `RATEL_API_KEY` set still gets `no_fake`.
- `recorded` answers from the fixture of the run with the same name and arguments. With no
  fixture, the model gets an error `no_fixture`.
- `live` runs the handler.

A run that sets a description for a tool (`tools.<name>.description`) gives the model that
description for that run. Each run response lists the tools in `declaredTools`.

A run names a tool by its bare name (`refund_order`), so two in-process servers with a tool of
the same name are refused: `serve` and `withRatel` throw. Give each tool its own name.

The name of a tool is the name it was made with (`refund_order`): use it in `ratel.yaml`, the run
request and the fixtures. The model sees it as `mcp__shop__refund_order`.

## `fake(tool, fn)`

- `fake(tool, fn)`: `tool` is a tool made with `tool()` of `@anthropic-ai/claude-agent-sdk`. `fn`
  gets the tool's input and the call (`{ name }`), and returns a `CallToolResult` or a promise of
  one. A `CallToolResult` in place of `fn` is the answer of every call. The input and the answer
  follow the tool: a fake of the wrong shape does not compile.
- `fake("name", fn)`: by the tool's name, untyped.

`simulate()` of `@ratel-ai/sdk/serve`, which asks Ratel's simulator, also fits as `fn`. A fake
that answers with a value that is not a `CallToolResult` goes to the model as text (JSON for an
object).

## `withRatel(options, { agent })`

It returns a copy of the options, for `query()` in production:

- the tools of each in-process MCP server go in the agent's Ratel catalog at their first call,
  and again when the catalog changes;
- `ratelHooks()` joins `options.hooks`.

Outside a sandbox run, every tool runs as before. `serve()` also takes these options: it starts
again from the options that `withRatel` got, so each call is recorded once.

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

- the tools of the in-process MCP servers that `serve` and `withRatel` wrap, which answer their
  own modes. They are matched by server key and tool name (`mcp__shop__search`): a tool of
  another server with the same tool name (`mcp__github__search`) still goes through the hook.
  `options.inProcess` lists them when you call `ratelHooks()` yourself;
- the tools of `INTERNAL_TOOLS`, which act only inside the agent (`Agent`, `Task`, `TodoWrite`,
  `ToolSearch`, `EnterPlanMode`, `ExitPlanMode`, `Skill` and the task list tools). They always go
  ahead and are not in the run response. `options.internal` replaces this list.

`serve` and `withRatel` add these hooks. Use `ratelHooks()` yourself only when you call `query()`
without them: `hooks: ratelHooks({ PreToolUse: [{ matcher: "Bash", hooks: [myCheck] }] })` keeps
your own hooks, after Ratel's.

Outside a run, the hooks do nothing.

## Tests

The tests run `serve()` with a scripted `query()`: it calls the tools through a real MCP client
and fires the hooks, as Claude Code does. They need no API key. One test runs a real `query()` of
the example through Claude Code. It runs only when `ANTHROPIC_API_KEY` is set:

```bash
pnpm --filter @ratel-ai/claude-agent-sdk test
ANTHROPIC_API_KEY=... pnpm --filter @ratel-ai/claude-agent-sdk test src/query.live.test.ts
```
