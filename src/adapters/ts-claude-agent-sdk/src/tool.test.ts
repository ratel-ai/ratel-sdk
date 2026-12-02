import { createSdkMcpServer, tool as sdkTool } from "@anthropic-ai/claude-agent-sdk";
import { simulate } from "@ratel-ai/sdk/serve";
import { declaredTools } from "@ratel-ai/sdk/tools";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import { type CallToolResult, ratelHooks, tool } from "./index.js";
import { closeAll, runOnce } from "./test-support/run.js";

const text = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }] });

const realRefund = vi.fn(async ({ order_id }: { order_id: string }) =>
  text(`${order_id} refunded`),
);

// Made at import, as most agents do: the modes and the description read the run.
const refundOrder = tool(
  "refund_order",
  "Refunds an order.",
  { order_id: z.string() },
  realRefund,
  {
    fake: ({ order_id }) => text(`${order_id} refunded (fake)`),
    annotations: { readOnlyHint: false },
  },
);
const lookupOrder = tool("lookup_order", "Finds an order.", { order_id: z.string() }, async () =>
  text("real lookup"),
);

const call = (t: typeof refundOrder | typeof lookupOrder) => async () =>
  t.handler({ order_id: "42" }, {});

afterEach(async () => {
  await closeAll();
  realRefund.mockClear();
});

describe("tool()", () => {
  it("returns the Claude Agent SDK's own tool, with its extras", () => {
    const plain = sdkTool(
      "refund_order",
      "Refunds an order.",
      { order_id: z.string() },
      realRefund,
    );
    expect(Object.keys(refundOrder).sort()).toEqual(Object.keys(plain).sort());
    expect(refundOrder.name).toBe("refund_order");
    expect(refundOrder.annotations).toEqual({ readOnlyHint: false });
    expect(createSdkMcpServer({ name: "shop", tools: [refundOrder, lookupOrder] }).type).toBe(
      "sdk",
    );
  });

  it("declares its definition", () => {
    expect(declaredTools()).toContainEqual({
      name: "refund_order",
      description: "Refunds an order.",
      inputSchema: expect.objectContaining({ required: ["order_id"] }),
    });
  });

  it("runs the handler outside a run", async () => {
    expect(await refundOrder.handler({ order_id: "7" }, {})).toEqual(text("7 refunded"));
  });

  it("answers from its fake in mode simulated", async () => {
    const { body } = await runOnce(call(refundOrder), { refund_order: { mode: "simulated" } });
    expect(body.output).toEqual(text("42 refunded (fake)"));
    expect(body.toolCalls[0]).toMatchObject({ name: "refund_order", mode: "simulated" });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers the model with no_fake when it has no fake", async () => {
    const { body } = await runOnce(call(lookupOrder), { lookup_order: { mode: "simulated" } });
    expect(body.output.isError).toBe(true);
    expect(body.toolCalls[0].error.code).toBe("no_fake");
  });

  it("answers from the fixture in mode recorded, and no_fixture without one", async () => {
    const fixtures = [{ tool: "refund_order", args: { order_id: "42" }, result: text("recorded") }];
    const recorded = await runOnce(
      call(refundOrder),
      { refund_order: { mode: "recorded" } },
      { fixtures },
    );
    expect(recorded.body.output).toEqual(text("recorded"));
    const missing = await runOnce(call(refundOrder), { refund_order: { mode: "recorded" } });
    expect(missing.body.toolCalls[0].error.code).toBe("no_fixture");
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the handler in mode live", async () => {
    const { body } = await runOnce(call(refundOrder), { refund_order: { mode: "live" } });
    expect(body.output).toEqual(text("42 refunded"));
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("gives the description a run sets to a server built in that run", async () => {
    const { body } = await runOnce(
      async () => {
        createSdkMcpServer({ name: "shop", tools: [refundOrder] });
        return refundOrder.description;
      },
      { refund_order: { mode: "simulated", description: "Refund a paid order." } },
    );
    expect(body.output).toBe("Refund a paid order.");
    expect(refundOrder.description).toBe("Refunds an order.");
  });

  it("is left alone by the PreToolUse hook", async () => {
    const hooks = ratelHooks();
    const { body } = await runOnce(async () => {
      const [matcher] = hooks.PreToolUse ?? [];
      return matcher?.hooks[0]?.(
        {
          session_id: "s",
          transcript_path: "/tmp/t",
          cwd: "/tmp",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__shop__refund_order",
          tool_input: { order_id: "1" },
          tool_use_id: "tu_1",
        },
        "tu_1",
        { signal: new AbortController().signal },
      );
    }, {});
    expect(body.output).toEqual({});
  });
});

describe("the type of fake", () => {
  it("follows the tool's input and answer", () => {
    tool("t", "d", { id: z.string(), n: z.number() }, async () => text(""), {
      fake: (args) => {
        expectTypeOf(args).toEqualTypeOf<{ id: string; n: number }>();
        return text(args.id);
      },
    });
    tool("t", "d", { id: z.string() }, async () => text(""), { fake: text("fixed") });
    tool("t", "d", { id: z.string() }, async () => text(""), { fake: async () => text("async") });
    tool("t", "d", { id: z.string() }, async () => text(""), { fake: simulate() });
  });

  it("gives a fake the call, as simulate() reads it", async () => {
    const seen = vi.fn((_args: { id: string }, call: { name: string }) => text(call.name));
    const t = tool("named", "d", { id: z.string() }, async () => text("real"), { fake: seen });
    const { body } = await runOnce(async () => t.handler({ id: "1" }, {}), {
      named: { mode: "simulated" },
    });
    expect(body.output).toEqual(text("named"));
  });

  it("rejects a fake of the wrong shape", () => {
    tool("t", "d", { id: z.string() }, async () => text(""), {
      // @ts-expect-error: the input has no `order_id`.
      fake: ({ order_id }) => text(order_id),
    });
    tool("t", "d", { id: z.string() }, async () => text(""), {
      // @ts-expect-error: a fake answers with a CallToolResult, like the tool.
      fake: () => ({ status: "refunded" }),
    });
    tool("t", "d", { id: z.string() }, async () => text(""), {
      // @ts-expect-error: a fixed answer is a CallToolResult too.
      fake: "refunded",
    });
  });
});
