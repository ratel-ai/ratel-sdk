import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";
import { generateText, type LanguageModel, stepCountIs, tool } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { sandboxTools } from "./serve.js";
import { MockLanguageModelV2, usage } from "./test-support/mock-model.js";

const handles: ServeHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

/** The shop: a live refund pushes to `refunds`, so a test sees whether it ran. */
function shop() {
  const refunds: string[] = [];
  const tools = {
    lookup_order: tool({
      description: "Look up an order.",
      inputSchema: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => ({ order_id, item: "Desk lamp" }),
    }),
    refund_order: tool({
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

/** A model that looks up A100, refunds it, then answers. */
function scriptedModel() {
  const call = (id: string, toolName: string) => ({
    content: [
      { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify({ order_id: "A100" }) },
    ],
    finishReason: "tool-calls",
    usage,
    warnings: [],
  });
  return new MockLanguageModelV2([
    call("c1", "lookup_order"),
    call("c2", "refund_order"),
    { content: [{ type: "text", text: "Refunded." }], finishReason: "stop", usage, warnings: [] },
  ]) as unknown as LanguageModel;
}

async function runAgent(
  base: Partial<RunRequest>,
  options: Parameters<typeof sandboxTools>[1] = {},
) {
  const { tools, refunds } = shop();
  const handle = await serve(
    async () => {
      const result = await generateText({
        model: scriptedModel(),
        tools: sandboxTools(tools, options),
        prompt: "Refund A100",
        stopWhen: stepCountIs(5),
      });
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
      ...base,
    }),
  });
  return { body: await res.json(), refunds };
}

describe("sandboxTools", () => {
  it("answers a simulated tool from its fake and never runs it", async () => {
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

  it("accepts a fixed value as a fake", async () => {
    const { body } = await runAgent(
      { tools: { lookup_order: { mode: "simulated" }, refund_order: { mode: "simulated" } } },
      { fakes: { lookup_order: { item: "fake lamp" }, refund_order: { ok: true } } },
    );
    expect(body.toolCalls.map((c: { result: unknown }) => c.result)).toEqual([
      { item: "fake lamp" },
      { ok: true },
    ]);
  });

  it("fails a simulated tool with no fake with no_fake, so the model sees an error", async () => {
    const { body, refunds } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } },
    });
    expect(refunds).toEqual([]);
    expect(body.toolCalls[1]).toMatchObject({ mode: "simulated", error: { code: "no_fake" } });
  });

  it("answers a recorded tool from the fixtures of the run", async () => {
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

  it("runs a live tool for real", async () => {
    const { refunds } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "live" } },
    });
    expect(refunds).toEqual(["A100"]);
  });

  it("keeps a tool with no execute as it is", () => {
    const client = tool({ description: "Asks the user.", inputSchema: z.object({}) });
    const wrapped = sandboxTools({ ask: client });
    expect(wrapped.ask).toBe(client);
  });

  it("runs execute outside a run", async () => {
    const { tools, refunds } = shop();
    const wrapped = sandboxTools(tools);
    await wrapped.refund_order.execute?.({ order_id: "Z" }, {
      toolCallId: "t",
      messages: [],
    } as never);
    expect(refunds).toEqual(["Z"]);
  });
});
