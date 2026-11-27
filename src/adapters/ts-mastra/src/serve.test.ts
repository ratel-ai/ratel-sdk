import { Agent } from "@mastra/core/agent";
import { createTool, Tool } from "@mastra/core/tools";
import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { sandboxTools } from "./serve.js";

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
  return { tools, refunds };
}

async function runAgent(
  run: Partial<RunRequest>,
  options: Parameters<typeof sandboxTools>[1] = {},
) {
  const { tools, refunds } = shop();
  const handle = await serve(
    async () => {
      const agent = new Agent({
        id: "shop",
        name: "shop",
        instructions: "Help the customer.",
        model: scriptedModel() as never,
        tools: sandboxTools(tools, options),
      });
      const result = await agent.generate("Refund A100", { maxSteps: 5 });
      return { reply: result.text };
    },
    { port: 0, host: "127.0.0.1" },
  );
  handles.push(handle);
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      v: 1,
      runId: "r1",
      input: "x",
      params: {},
      tools: {},
      fixtures: [],
      ...run,
    }),
  });
  return { body: await res.json(), refunds };
}

describe("sandboxTools (Mastra)", () => {
  it("keeps each tool a Mastra Tool", () => {
    const wrapped = sandboxTools(shop().tools);
    expect(wrapped.refund_order).toBeInstanceOf(Tool);
    expect(wrapped.refund_order.id).toBe("refund_order");
  });

  it("answers a simulated tool from its fake in a real Agent loop, and never runs it", async () => {
    const { body, refunds } = await runAgent(
      { tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } } },
      { fakes: { refund_order: ({ order_id }) => ({ order_id, status: "simulated" }) } },
    );
    expect(refunds).toEqual([]);
    expect(body.output).toEqual({ reply: "Refunded." });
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

  it("fails a simulated tool with no fake with no_fake", async () => {
    const { body, refunds } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } },
    });
    expect(refunds).toEqual([]);
    expect(body.toolCalls[1]).toMatchObject({ mode: "simulated", error: { code: "no_fake" } });
  });

  it("runs a live tool for real", async () => {
    const { refunds } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "live" } },
    });
    expect(refunds).toEqual(["A100"]);
  });
});
