import { Agent } from "@mastra/core/agent";
import { createTool, Tool } from "@mastra/core/tools";
import type { RunRequest, ServeHandle } from "@ratel-ai/sdk/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fake, serve, withRatel } from "./index.js";

vi.mock("@ratel-ai/sdk", () => {
  throw new Error("serve loaded the native engine");
});

const handles: ServeHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A streaming model (AI SDK v2 spec) that looks up A100, refunds it, then answers. */
function scriptedModel() {
  type Part = Record<string, unknown> & { type: string };
  const turns: Part[][] = [
    [
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "lookup_order",
        input: '{"order_id":"A100"}',
      },
    ],
    [
      {
        type: "tool-call",
        toolCallId: "c2",
        toolName: "refund_order",
        input: '{"order_id":"A100"}',
      },
    ],
    [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "Refunded." },
      { type: "text-end", id: "t" },
    ],
  ];
  let call = 0;
  const reply = (): Part[] => {
    const parts = turns[Math.min(call++, turns.length - 1)];
    const finishReason = parts[0].type === "tool-call" ? "tool-calls" : "stop";
    return [
      { type: "stream-start", warnings: [] },
      ...parts,
      { type: "finish", finishReason, usage },
    ];
  };
  return {
    specificationVersion: "v2",
    provider: "mock",
    modelId: "mock",
    supportedUrls: {},
    async doGenerate() {
      const parts = reply();
      return {
        content: parts.flatMap((p) =>
          p.type === "tool-call"
            ? [p]
            : p.type === "text-delta"
              ? [{ type: "text", text: p.delta }]
              : [],
        ),
        finishReason: parts.at(-1)?.finishReason,
        usage,
        warnings: [],
      };
    },
    async doStream() {
      const parts = reply();
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}

function shop() {
  const refunds: string[] = [];
  const tools = {
    lookup_order: createTool({
      id: "lookup_order",
      description: "Look up an order.",
      inputSchema: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => ({ order_id, item: "Desk lamp" }),
    }),
    refund_order: createTool({
      id: "refund_order",
      description: "Refund an order.",
      inputSchema: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => {
        refunds.push(order_id);
        return { order_id, status: "refunded" };
      },
    }),
  };
  const agent = new Agent({
    id: "shop",
    name: "shop",
    instructions: "Help the customer.",
    model: scriptedModel() as never,
    tools,
    defaultOptions: { maxSteps: 5 },
  });
  return { agent, tools, refunds };
}

async function runAgent(
  run: Partial<RunRequest>,
  build: (s: ReturnType<typeof shop>) => Parameters<typeof serve>[1] = () => ({}),
) {
  const s = shop();
  const handle = await serve(s.agent, { port: 0, host: "127.0.0.1", ...build(s) });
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
      ...run,
    }),
  });
  return { body: await res.json(), refunds: s.refunds, agent: s.agent };
}

describe("serve (Mastra)", () => {
  it("answers a simulated tool from its fake in a real Agent loop, and never runs it", async () => {
    const { body, refunds } = await runAgent(
      { tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } } },
      ({ tools }) => ({
        fakes: [fake(tools.refund_order, ({ order_id }) => ({ order_id, status: "simulated" }))],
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

  it("lists the agent's tools in declaredTools, with their schemas", async () => {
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

  it("answers recorded tools from the fixtures and fails a missing one with no_fixture", async () => {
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

  it("fails a simulated tool with no fake with no_fake outside a Ratel sandbox", async () => {
    const { body, refunds } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } },
    });
    expect(refunds).toEqual([]);
    expect(body.toolCalls[1]).toMatchObject({ mode: "simulated", error: { code: "no_fake" } });
  });

  it("runs a live tool for real, and leaves the served agent's tools as they were", async () => {
    const { refunds, agent } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "live" } },
    });
    expect(refunds).toEqual(["A100"]);
    const tools = (await agent.listTools()) as Record<string, unknown>;
    expect(tools.refund_order).toBeInstanceOf(Tool);
    expect(Object.getOwnPropertySymbols(tools.refund_order)).not.toContain(
      Symbol.for("@ratel-ai/sdk.tool-hooked"),
    );
  });
});

describe("withRatel (Mastra)", () => {
  it("returns a copy of the agent whose tools keep their class, and leaves the agent alone", async () => {
    const { agent } = shop();
    const wrapped = withRatel(agent);
    // A @mastra/core with no Agent.__fork (before 1.2x) wraps the agent itself.
    if (typeof (agent as { __fork?: unknown }).__fork === "function") {
      expect(wrapped).not.toBe(agent);
    }
    const tools = (await wrapped.listTools()) as Record<string, { id: string }>;
    expect(tools.refund_order).toBeInstanceOf(Tool);
    expect(tools.refund_order.id).toBe("refund_order");
    expect(Object.getOwnPropertySymbols(tools.refund_order)).toContain(
      Symbol.for("@ratel-ai/sdk.tool-hooked"),
    );
  });

  it("runs the tools for real outside a run", async () => {
    const { agent, refunds } = shop();
    const result = await withRatel(agent).generate("Refund A100");
    expect(result.text).toBe("Refunded.");
    expect(refunds).toEqual(["A100"]);
  });
});

describe("serve (Mastra) on a @mastra/core with no Agent.__fork", () => {
  /** A model that answers with text after `delayMs`, and keeps each call's tool descriptions. */
  function describingModel(seen: Record<string, string>[], delays: number[]) {
    const answer = async (options: { tools?: { name: string; description?: string }[] }) => {
      seen.push(
        Object.fromEntries((options.tools ?? []).map((t) => [t.name, t.description ?? ""])),
      );
      await new Promise((done) => setTimeout(done, delays.shift() ?? 0));
    };
    return {
      specificationVersion: "v2",
      provider: "mock",
      modelId: "mock",
      supportedUrls: {},
      async doGenerate(options: never) {
        await answer(options);
        return {
          content: [{ type: "text", text: "ok" }],
          finishReason: "stop",
          usage,
          warnings: [],
        };
      },
      async doStream(options: never) {
        await answer(options);
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of [
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "t" },
                { type: "text-delta", id: "t", delta: "ok" },
                { type: "text-end", id: "t" },
                { type: "finish", finishReason: "stop", usage },
              ])
                controller.enqueue(part);
              controller.close();
            },
          }),
        };
      },
    };
  }

  it("keeps a run's description out of an overlapping run", async () => {
    const seen: Record<string, string>[] = [];
    const agent = new Agent({
      id: "shop",
      name: "shop",
      instructions: "Help the customer.",
      model: describingModel(seen, [150, 0, 0]) as never,
      tools: shop().tools,
    });
    Object.defineProperty(agent, "__fork", { value: undefined });
    const handle = await serve(agent, { port: 0, host: "127.0.0.1" });
    handles.push(handle);
    const post = (tools: RunRequest["tools"]) =>
      fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ v: 1, runId: "r", input: "Hi", params: {}, tools, fixtures: [] }),
      }).then((res) => res.status);
    const fix = post({ lookup_order: { mode: "live", description: "FIX TEXT" } });
    await new Promise((done) => setTimeout(done, 30));
    const baseline = post({ lookup_order: { mode: "live" } });
    expect(await Promise.all([fix, baseline])).toEqual([200, 200]);
    expect(await post({ lookup_order: { mode: "live" } })).toBe(200);
    expect(seen.map((tools) => tools.lookup_order)).toEqual([
      "FIX TEXT",
      "Look up an order.",
      "Look up an order.",
    ]);
  });
});
