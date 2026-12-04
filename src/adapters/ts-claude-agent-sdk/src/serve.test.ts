// serve(options) and withRatel(options) with a scripted query(): the "model" calls the tools of
// the in-process MCP servers through a real MCP client, and fires the hooks for the other tools,
// as Claude Code does. No API key is needed.
import {
  createSdkMcpServer,
  type HookCallback,
  type HookInput,
  type Options,
  type SDKUserMessage,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fake, serve, withRatel } from "./index.js";
import { closeAll, post, track } from "./test-support/run.js";

/** One step of the scripted model: call a tool, or list the tools of a server. */
type Step = { tool: string; args?: Record<string, unknown>; response?: unknown } | { list: string };

const model = vi.hoisted(() => ({
  steps: [] as unknown[],
  prompts: [] as unknown[],
  options: [] as unknown[],
  subtype: "success",
  isError: false,
  structured: undefined as unknown,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const real = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...real,
    query: ({ prompt, options }: { prompt: unknown; options: Options }) =>
      scripted(prompt, options),
  };
});

const base = { session_id: "s", transcript_path: "/tmp/t", cwd: "/tmp" };
const signal = new AbortController().signal;

async function fire(hooks: Options["hooks"], input: HookInput) {
  const answers = [];
  for (const matcher of hooks?.[input.hook_event_name] ?? []) {
    for (const callback of matcher.hooks as HookCallback[]) {
      answers.push(
        await callback(input, "tool_use_id" in input ? input.tool_use_id : "", { signal }),
      );
    }
  }
  return answers[0] as { hookSpecificOutput?: { permissionDecision?: string } } | undefined;
}

async function* scripted(prompt: unknown, options: Options) {
  const messages: unknown[] = [];
  if (typeof prompt === "string") messages.push(prompt);
  else for await (const message of prompt as AsyncIterable<SDKUserMessage>) messages.push(message);
  model.prompts.push(messages);
  model.options.push(options);
  const clients = new Map<string, Client>();
  const connect = async (name: string) => {
    const known = clients.get(name);
    if (known) return known;
    const server = options.mcpServers?.[name];
    if (server?.type !== "sdk") throw new Error(`no in-process server ${name}`);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "scripted", version: "1.0.0" });
    await client.connect(clientSide);
    clients.set(name, client);
    return client;
  };
  const results: unknown[] = [];
  for (const [index, step] of (model.steps as Step[]).entries()) {
    if ("list" in step) {
      const { tools } = await (await connect(step.list)).listTools();
      results.push(tools.map((t) => ({ name: t.name, description: t.description })));
      continue;
    }
    const args = step.args ?? {};
    const id = `tu_${index}`;
    const pre = {
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: step.tool,
      tool_input: args,
      tool_use_id: id,
    } as const;
    const decision = await fire(options.hooks, pre);
    if (decision?.hookSpecificOutput?.permissionDecision === "deny") {
      results.push({ denied: step.tool });
      continue;
    }
    const match = /^mcp__(.+?)__(.+)$/.exec(step.tool);
    const response =
      match?.[1] && match[2] && options.mcpServers?.[match[1]]?.type === "sdk"
        ? await (await connect(match[1])).callTool({ name: match[2], arguments: args })
        : step.response;
    await fire(options.hooks, { ...pre, hook_event_name: "PostToolUse", tool_response: response });
    results.push(response);
  }
  await Promise.all([...clients.values()].map((client) => client.close()));
  yield {
    type: "result",
    subtype: model.subtype,
    is_error: model.isError,
    result: model.isError ? "API Error: 529 Overloaded" : JSON.stringify(results),
    structured_output: model.structured,
    errors: model.subtype === "success" ? undefined : ["too many turns"],
    usage: { input_tokens: 100, output_tokens: 20 },
    total_cost_usd: 0.25,
  };
}

const realRefund = vi.fn(async ({ order_id }: { order_id: string }) => ({
  content: [{ type: "text" as const, text: `order ${order_id} refunded for real` }],
}));

const refundOrder = tool("refund_order", "Refunds an order.", { order_id: z.string() }, realRefund);

function agentOptions(): Options {
  return {
    systemPrompt: "You are the support agent of a web shop.",
    mcpServers: {
      shop: createSdkMcpServer({ name: "shop", version: "2.0.0", tools: [refundOrder] }),
      github: { type: "stdio", command: "github-mcp" },
    },
  };
}

const refundStep = { tool: "mcp__shop__refund_order", args: { order_id: "42" } };
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

async function start(options: Options, extra: Parameters<typeof serve>[1] = {}) {
  return track(serve(options, { port: 0, host: "127.0.0.1", agent: "support", ...extra }));
}

/** The results the scripted model got, in order. */
// biome-ignore lint/suspicious/noExplicitAny: the run response is JSON.
const results = (body: any) => JSON.parse(body.output);

afterEach(async () => {
  await closeAll();
  realRefund.mockClear();
  model.steps = [];
  model.prompts = [];
  model.options = [];
  model.subtype = "success";
  model.isError = false;
  model.structured = undefined;
});

describe("serve(options, { agent, fakes })", () => {
  it("answers a tool from its typed fake in mode simulated", async () => {
    model.steps = [refundStep];
    const handle = await start(agentOptions(), {
      fakes: [fake(refundOrder, ({ order_id }) => text(`refunded ${order_id} (fake)`))],
    });
    const { status, body } = await post(
      handle,
      { refund_order: { mode: "simulated" } },
      {
        input: { message: "Refund order 42." },
      },
    );
    expect(status).toBe(200);
    expect(results(body)).toEqual([text("refunded 42 (fake)")]);
    expect(body.toolCalls).toEqual([
      {
        name: "refund_order",
        args: { order_id: "42" },
        mode: "simulated",
        result: text("refunded 42 (fake)"),
      },
    ]);
    expect(body.declaredTools).toEqual([
      expect.objectContaining({ name: "refund_order", description: "Refunds an order." }),
    ]);
    expect(realRefund).not.toHaveBeenCalled();
    expect(model.prompts).toEqual([["Refund order 42."]]);
  });

  it("finds a fake by the tool's name", async () => {
    model.steps = [refundStep];
    const handle = await start(agentOptions(), { fakes: [fake("refund_order", text("by name"))] });
    const { body } = await post(
      handle,
      { refund_order: { mode: "simulated" } },
      { input: "Refund 42." },
    );
    expect(results(body)).toEqual([text("by name")]);
  });

  it("answers the model with no_fake when a simulated tool has no fake", async () => {
    model.steps = [refundStep];
    const handle = await start(agentOptions());
    const { body } = await post(
      handle,
      { refund_order: { mode: "simulated" } },
      { input: "Refund 42." },
    );
    const [answer] = results(body);
    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toMatch(/^no_fake: /);
    expect(body.toolCalls[0]).toMatchObject({ name: "refund_order", error: { code: "no_fake" } });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers from the fixture in mode recorded, and no_fixture without one", async () => {
    model.steps = [refundStep, { tool: "mcp__shop__refund_order", args: { order_id: "7" } }];
    const handle = await start(agentOptions());
    const { body } = await post(
      handle,
      { refund_order: { mode: "recorded" } },
      {
        input: "Refund 42 and 7.",
        fixtures: [{ tool: "refund_order", args: { order_id: "42" }, result: text("recorded") }],
      },
    );
    const [first, second] = results(body);
    expect(first).toEqual(text("recorded"));
    expect(second.content[0].text).toMatch(/^no_fixture: /);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the real handler in mode live", async () => {
    model.steps = [refundStep];
    const handle = await start(agentOptions());
    const { body } = await post(
      handle,
      { refund_order: { mode: "live" } },
      { input: "Refund 42." },
    );
    expect(results(body)).toEqual([text("order 42 refunded for real")]);
    expect(body.toolCalls[0]).toMatchObject({ mode: "live" });
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("gives the model the description a run sets, and keeps the agent's server as it was", async () => {
    model.steps = [{ list: "shop" }];
    const options = agentOptions();
    const handle = await start(options);
    const { body } = await post(
      handle,
      {
        refund_order: { mode: "simulated", description: "Refund a paid order by its id." },
      },
      { input: "Which tools?" },
    );
    expect(results(body)).toEqual([
      [{ name: "refund_order", description: "Refund a paid order by its id." }],
    ]);
    const again = await post(
      handle,
      { refund_order: { mode: "simulated" } },
      { input: "Which tools?" },
    );
    expect(results(again.body)).toEqual([
      [{ name: "refund_order", description: "Refunds an order." }],
    ]);
    // Each run gets a server of its own; the agent's server is never changed.
    expect((model.options[0] as Options).mcpServers?.shop).not.toBe(options.mcpServers?.shop);
  });

  it("denies a built-in tool unless the run sets it live", async () => {
    model.steps = [{ tool: "Bash", args: { command: "ls" }, response: { stdout: "a.txt" } }];
    const handle = await start(agentOptions());
    const denied = await post(handle, {}, { input: "List the files." });
    expect(results(denied.body)).toEqual([{ denied: "Bash" }]);
    expect(denied.body.toolCalls[0]).toMatchObject({ name: "Bash", error: { code: "not_live" } });
    const live = await post(handle, { Bash: { mode: "live" } }, { input: "List the files." });
    expect(results(live.body)).toEqual([{ stdout: "a.txt" }]);
    expect(live.body.toolCalls[0]).toMatchObject({
      name: "Bash",
      mode: "live",
      result: { stdout: "a.txt" },
    });
  });

  it("denies an external MCP tool whose bare name is an in-process tool's", async () => {
    // github has a refund_order too: only shop's is in-process and faked.
    model.steps = [
      {
        tool: "mcp__github__refund_order",
        args: { order_id: "42" },
        response: text("refunded on github"),
      },
    ];
    const handle = await start(agentOptions(), { fakes: [fake(refundOrder, text("faked"))] });
    const { body } = await post(handle, {}, { input: "Refund 42." });
    expect(results(body)).toEqual([{ denied: "mcp__github__refund_order" }]);
    expect(body.toolCalls).toEqual([
      expect.objectContaining({
        name: "mcp__github__refund_order",
        mode: "simulated",
        error: expect.objectContaining({ code: "not_live" }),
      }),
    ]);
  });

  it("keeps external MCP servers and the agent's own hooks", async () => {
    const mine = vi.fn(async () => ({}));
    const handle = await start({ ...agentOptions(), hooks: { Stop: [{ hooks: [mine] }] } });
    await post(handle, {}, { input: "Hi." });
    const used = model.options[0] as Options;
    expect(used.mcpServers?.github).toEqual({ type: "stdio", command: "github-mcp" });
    expect(used.hooks?.Stop?.[0]?.hooks).toEqual([mine]);
    expect(used.hooks?.PreToolUse).toHaveLength(1);
  });

  it("puts the run's usage and cost in the run response", async () => {
    const handle = await start(agentOptions());
    const { body } = await post(handle, {}, { input: "Hi." });
    expect(body.usage).toEqual({ inputTokens: 100, outputTokens: 20, costUsd: 0.25 });
  });

  it("answers with structured_output when the options set outputFormat", async () => {
    model.structured = { refunded: true };
    const handle = await start({
      ...agentOptions(),
      outputFormat: { type: "json_schema", schema: { type: "object" } },
    });
    const { body } = await post(handle, {}, { input: "Refund 42." });
    expect(body.output).toEqual({ refunded: true });
  });

  it("fails the run when query() ends with an error", async () => {
    model.subtype = "error_max_turns";
    const handle = await start(agentOptions());
    const { status, body } = await post(handle, {}, { input: "Hi." });
    expect(status).toBe(500);
    expect(body.error.message).toMatch(/error_max_turns: too many turns/);
  });

  it("fails the run when the result is a success with is_error (an API error)", async () => {
    model.isError = true;
    const handle = await start(agentOptions());
    const { status, body } = await post(handle, {}, { input: "Hi." });
    expect(status).toBe(500);
    expect(body.error.message).toMatch(/API Error: 529 Overloaded/);
  });

  it("refuses two in-process servers with a tool of the same name", () => {
    const search = (from: string) =>
      tool("search", `Searches ${from}.`, { query: z.string() }, async () => text(from));
    const options: Options = {
      mcpServers: {
        shop: createSdkMcpServer({ name: "shop", tools: [search("the shop")] }),
        docs: createSdkMcpServer({ name: "docs", tools: [search("the docs")] }),
      },
    };
    expect(() => serve(options, { agent: "support" })).toThrow(
      /search.*in-process MCP servers shop and docs/,
    );
    expect(() => withRatel(options, { agent: "support" })).toThrow(/search/);
  });

  it("takes { messages }: system messages join the system prompt, user messages the prompt", async () => {
    const handle = await start(agentOptions());
    await post(
      handle,
      {},
      {
        input: {
          messages: [
            { role: "system", content: "Answer in Italian." },
            { role: "user", content: "Hi." },
            { role: "user", content: [{ type: "text", text: "Refund 42." }] },
          ],
        },
      },
    );
    expect((model.options[0] as Options).systemPrompt).toBe(
      "You are the support agent of a web shop.\n\nAnswer in Italian.",
    );
    expect(model.prompts[0]).toEqual([
      { type: "user", message: { role: "user", content: "Hi." }, parent_tool_use_id: null },
      {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Refund 42." }] },
        parent_tool_use_id: null,
      },
    ]);
  });

  it("refuses an input with assistant messages", async () => {
    const handle = await start(agentOptions());
    const { status, body } = await post(
      handle,
      {},
      {
        input: {
          messages: [
            { role: "user", content: "Hi." },
            { role: "assistant", content: "Hello." },
          ],
        },
      },
    );
    expect(status).toBe(500);
    expect(body.error.code).toBe("invalid_input");
  });
});

describe("withRatel(options, { agent })", () => {
  it("needs the agent's name", () => {
    expect(() => withRatel(agentOptions(), { agent: "" })).toThrow(/agent's name/);
  });

  it("runs the tools as before outside a run, and adds the hooks", async () => {
    const options = withRatel(agentOptions(), { agent: "support" });
    expect(options.hooks?.PreToolUse).toHaveLength(1);
    const server = options.mcpServers?.shop;
    if (server?.type !== "sdk") throw new Error("no shop server");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    const result = await client.callTool({ name: "refund_order", arguments: { order_id: "9" } });
    await client.close();
    expect(result.content).toEqual(text("order 9 refunded for real").content);
  });

  it("is served as the options it got: each call is recorded once", async () => {
    model.steps = [refundStep];
    const handle = await start(withRatel(agentOptions(), { agent: "support" }), {
      fakes: [fake(refundOrder, text("faked"))],
    });
    const { body } = await post(
      handle,
      { refund_order: { mode: "simulated" } },
      { input: "Refund 42." },
    );
    expect(body.toolCalls).toHaveLength(1);
    expect(results(body)).toEqual([text("faked")]);
    expect((model.options[0] as Options).hooks?.PreToolUse).toHaveLength(1);
  });
});
