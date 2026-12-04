import {
  Agent,
  type Handoff,
  handoff,
  type MCPServer,
  type Model,
  type ModelResponse,
  run,
  tool,
  Usage,
} from "@openai/agents";
import type { RunRequest, ServeHandle } from "@ratel-ai/sdk/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fake, openAIAgentsToolsMapping, serve, withRatel } from "./index.js";

vi.mock("@ratel-ai/sdk", () => {
  throw new Error("serve loaded the native engine");
});

const catalogsSent = vi.hoisted(() => [] as (string | undefined)[]);
vi.mock("@ratel-ai/sdk/tools", async (importOriginal) => {
  const original = await importOriginal<typeof import("@ratel-ai/sdk/tools")>();
  return {
    ...original,
    sendToolCatalogs: (agent?: string) => {
      catalogsSent.push(agent);
      original.sendToolCatalogs(agent);
    },
  };
});

const handles: ServeHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

/** A model that looks up A100, refunds it, then answers with the tool outputs it saw. */
class ScriptedModel implements Model {
  seen: string[] = [];
  private step = 0;
  async getResponse(request: Parameters<Model["getResponse"]>[0]): Promise<ModelResponse> {
    const input = Array.isArray(request.input) ? request.input : [];
    for (const item of input) {
      const output =
        (item as { type?: string; output?: unknown }).type === "function_call_result"
          ? (item as { output?: unknown }).output
          : undefined;
      if (output !== undefined) this.seen.push(JSON.stringify(output));
    }
    const call = (name: string) => ({
      type: "function_call" as const,
      callId: `c${this.step}`,
      name,
      arguments: '{"order_id":"A100"}',
      status: "completed" as const,
    });
    const step = this.step++;
    const output =
      step === 0
        ? [call("lookup_order")]
        : step === 1
          ? [call("refund_order")]
          : [
              {
                type: "message" as const,
                role: "assistant" as const,
                status: "completed" as const,
                content: [{ type: "output_text" as const, text: "Refunded." }],
              },
            ];
    return { usage: new Usage(), output } as ModelResponse;
  }
  // biome-ignore lint/correctness/useYield: the tests never stream.
  async *getStreamedResponse(): AsyncIterable<never> {
    throw new Error("not used");
  }
}

function shop() {
  const refunds: string[] = [];
  const tools = [
    tool({
      name: "lookup_order",
      description: "Look up an order.",
      parameters: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => ({ order_id, item: "Desk lamp" }),
    }),
    tool({
      name: "refund_order",
      description: "Refund an order.",
      parameters: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => {
        refunds.push(order_id);
        return { order_id, status: "refunded" };
      },
    }),
  ];
  return { tools, refunds };
}

function shopAgent(model: Model, tools: ReturnType<typeof shop>["tools"]) {
  return new Agent({ name: "shop", instructions: "Help.", model, tools });
}

async function runAgent(
  request: Partial<RunRequest>,
  build: (tools: ReturnType<typeof shop>["tools"]) => Parameters<typeof serve>[1] = () => ({}),
) {
  const { tools, refunds } = shop();
  const model = new ScriptedModel();
  const agent = shopAgent(model, tools);
  const handle = await serve(agent, { port: 0, host: "127.0.0.1", ...build(tools) });
  handles.push(handle);
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      v: 1,
      runId: "r1",
      input: { message: "Refund A100" },
      params: {},
      tools: {},
      fixtures: [],
      ...request,
    }),
  });
  return { body: await res.json(), refunds, seen: model.seen, agent };
}

describe("serve (OpenAI Agents)", () => {
  it("answers a simulated tool from its fake in a real run, and never runs it", async () => {
    const { body, refunds } = await runAgent(
      { tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } } },
      (tools) => ({
        fakes: [fake(tools[1], ({ order_id }) => ({ order_id, status: "simulated" }))],
      }),
    );
    expect(refunds).toEqual([]);
    expect(body.output).toBe("Refunded.");
    expect(body.toolCalls).toEqual([
      {
        name: "lookup_order",
        args: { order_id: "A100" },
        mode: "live",
        result: { order_id: "A100", item: "Desk lamp" },
      },
      {
        name: "refund_order",
        args: { order_id: "A100" },
        mode: "simulated",
        result: { order_id: "A100", status: "simulated" },
      },
    ]);
  });

  it("lists the agent's function tools in declaredTools", async () => {
    const { body } = await runAgent(
      { tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } } },
      () => ({ fakes: [fake("refund_order", { status: "simulated" })] }),
    );
    expect(body.declaredTools.map((t: { name: string }) => t.name)).toEqual([
      "lookup_order",
      "refund_order",
    ]);
    expect(body.declaredTools[1]).toMatchObject({
      description: "Refund an order.",
      inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
    });
  });

  it("answers the model with no_fake for a simulated tool with no fake", async () => {
    const { body, refunds, seen } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } },
    });
    expect(refunds).toEqual([]);
    expect(body.toolCalls[1]).toMatchObject({ mode: "simulated", error: { code: "no_fake" } });
    expect(seen.join("\n")).toContain("no_fake");
  });

  it("answers recorded tools from the fixtures", async () => {
    const { body, refunds } = await runAgent({
      tools: { lookup_order: { mode: "recorded" }, refund_order: { mode: "recorded" } },
      fixtures: [
        { tool: "lookup_order", args: { order_id: "A100" }, result: { item: "recorded lamp" } },
      ],
    });
    expect(refunds).toEqual([]);
    expect(body.toolCalls[0]).toMatchObject({
      mode: "recorded",
      result: { item: "recorded lamp" },
    });
    expect(body.toolCalls[1]).toMatchObject({ mode: "recorded", error: { code: "no_fixture" } });
  });

  it("runs a live tool for real, and leaves the served agent's tools as they were", async () => {
    const { refunds, agent } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "live" } },
    });
    expect(refunds).toEqual(["A100"]);
    expect(Object.getOwnPropertySymbols(agent.tools[1])).not.toContain(
      Symbol.for("@ratel-ai/sdk.tool-hooked"),
    );
  });

  it("leaves hosted tools as they are", () => {
    const hosted = { type: "hosted_tool", name: "web_search" };
    expect(openAIAgentsToolsMapping().read(hosted, undefined)).toBeUndefined();
  });
});

describe("withRatel (OpenAI Agents)", () => {
  it("returns a clone of the agent that runs its tools for real outside a run", async () => {
    const { tools, refunds } = shop();
    const agent = shopAgent(new ScriptedModel(), tools);
    const wrapped = withRatel(agent);
    expect(wrapped).not.toBe(agent);
    expect(wrapped).toBeInstanceOf(Agent);
    const result = await run(wrapped, "Refund A100");
    expect(result.finalOutput).toBe("Refunded.");
    expect(refunds).toEqual(["A100"]);
  });

  it("sends the agent's catalog at each turn, also when the model calls no tool", async () => {
    const quiet: Model = {
      async getResponse() {
        return {
          usage: new Usage(),
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Hello." }],
            },
          ],
        } as ModelResponse;
      },
      // biome-ignore lint/correctness/useYield: the tests never stream.
      async *getStreamedResponse(): AsyncIterable<never> {
        throw new Error("not used");
      },
    };
    catalogsSent.length = 0;
    const agent = withRatel(shopAgent(quiet, shop().tools), { agent: "quiet-shop" });
    const result = await run(agent, "Hi");
    expect(result.finalOutput).toBe("Hello.");
    expect(catalogsSent).toEqual(["quiet-shop"]);
  });
});

/**
 * A model for two agents: triage hands off to billing (when `handTo` is set), billing calls
 * `toolName`, then answers with the tool output it saw.
 */
class HandoffModel implements Model {
  constructor(
    private readonly toolName: string,
    private readonly args: Record<string, unknown>,
    private readonly handTo?: string,
  ) {}
  async getResponse(request: Parameters<Model["getResponse"]>[0]): Promise<ModelResponse> {
    const input = Array.isArray(request.input) ? request.input : [];
    const results = new Map<string, unknown>();
    for (const item of input) {
      const it = item as { type?: string; callId?: string; output?: unknown };
      if (it.type === "function_call_result" && it.callId) results.set(it.callId, it.output);
    }
    const call = (name: string, callId: string, args: Record<string, unknown>) => ({
      type: "function_call" as const,
      callId,
      name,
      arguments: JSON.stringify(args),
      status: "completed" as const,
    });
    let output: unknown[];
    if (results.has("tool")) {
      output = [
        {
          type: "message" as const,
          role: "assistant" as const,
          status: "completed" as const,
          content: [{ type: "output_text" as const, text: JSON.stringify(results.get("tool")) }],
        },
      ];
    } else if (this.handTo && !results.has("handoff")) {
      output = [call(`transfer_to_${this.handTo}`, "handoff", {})];
    } else {
      output = [call(this.toolName, "tool", this.args)];
    }
    return { usage: new Usage(), output } as ModelResponse;
  }
  // biome-ignore lint/correctness/useYield: the tests never stream.
  async *getStreamedResponse(): AsyncIterable<never> {
    throw new Error("not used");
  }
}

/** An MCP server in memory with one tool, `create_issue`, that records its real calls. */
function issuesServer() {
  const created: unknown[] = [];
  const server: MCPServer = {
    name: "issues",
    cacheToolsList: false,
    async connect() {},
    async close() {},
    async invalidateToolsCache() {},
    async listTools() {
      return [
        {
          name: "create_issue",
          description: "File an issue.",
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
            additionalProperties: false,
          },
        },
      ];
    },
    async callTool(_name, args) {
      created.push(args);
      return [{ type: "text", text: JSON.stringify({ id: 1, source: "real" }) }];
    },
  };
  return { server, created };
}

async function post(handle: ServeHandle, tools: RunRequest["tools"]) {
  handles.push(handle);
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ v: 1, runId: "r1", input: "Help", params: {}, tools, fixtures: [] }),
  });
  return res.json();
}

describe("every tool the agent can reach follows the run (OpenAI Agents)", () => {
  const cases = [
    ["a function tool", "refund_order", { order_id: "A100" }],
    ["an MCP server's tool", "create_issue", { title: "Broken" }],
  ] as const;
  const fakes = [
    fake("refund_order", { status: "faked" }),
    fake("create_issue", { id: 99, source: "fake" }),
  ];
  const faked = { refund_order: { status: "faked" }, create_issue: { id: 99, source: "fake" } };

  it.each(cases)("%s of the served agent", async (_kind, name, args) => {
    const { tools, refunds } = shop();
    const { server, created } = issuesServer();
    const agent = new Agent({
      name: "shop",
      model: new HandoffModel(name, args),
      tools,
      mcpServers: [server],
    });
    const body = await post(await serve(agent, { port: 0, host: "127.0.0.1", fakes }), {
      [name]: { mode: "simulated" },
    });
    expect(refunds).toEqual([]);
    expect(created).toEqual([]);
    expect(body.toolCalls).toEqual([{ name, args, mode: "simulated", result: faked[name] }]);
    expect(body.declaredTools.map((t: { name: string }) => t.name)).toContain("create_issue");
  });

  for (const form of ["listed", "handoff(agent)"] as const) {
    it.each(cases)(`%s of an agent it hands off to (${form})`, async (_kind, name, args) => {
      const { tools, refunds } = shop();
      const { server, created } = issuesServer();
      const billing = new Agent({
        name: "billing",
        model: new HandoffModel(name, args),
        tools,
        mcpServers: [server],
      });
      const triage = new Agent({
        name: "triage",
        model: new HandoffModel(name, args, "billing"),
        handoffs: [form === "listed" ? billing : handoff(billing)],
      });
      const body = await post(await serve(triage, { port: 0, host: "127.0.0.1", fakes }), {
        [name]: { mode: "simulated" },
      });
      expect(refunds).toEqual([]);
      expect(created).toEqual([]);
      expect(body.toolCalls).toEqual([{ name, args, mode: "simulated", result: faked[name] }]);
      // The agents passed in stay as they were.
      expect(triage.handoffs[0]).toBe(form === "listed" ? billing : triage.handoffs[0]);
      expect(billing.tools).toBe(tools);
    });
  }

  it("withRatel puts the tools of the agents it hands off to on Ratel", async () => {
    const { tools } = shop();
    const billing = new Agent({ name: "billing", tools });
    const triage = withRatel(new Agent({ name: "triage", handoffs: [billing, handoff(billing)] }));
    const [listed, made] = triage.handoffs as [Agent, Handoff];
    expect(listed).not.toBe(billing);
    expect(made.agent).toBe(listed);
  });
});
