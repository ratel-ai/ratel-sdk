import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { declaredTools, ratelTools, type ToolsHookOptions } from "@ratel-ai/sdk/tools";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import { claudeAgentSdk, type ToolInput, type ToolOutput } from "./index.js";
import { closeAll, runOnce } from "./test-support/run.js";

const realRefund = vi.fn(async ({ order_id }: { order_id: string }) => ({
  content: [{ type: "text" as const, text: `order ${order_id} refunded for real` }],
}));

const tools = () => [
  tool("refund_order", "Refunds an order.", { order_id: z.string() }, realRefund),
];

const fakes = { refund_order: (input: { order_id: string }) => ({ status: "faked", ...input }) };

/** Build the tools inside the run, as the lift recipe says, and call the refund once. */
const agent =
  (options: ToolsHookOptions = { fakes }) =>
  async () => {
    const [refund] = ratelTools(tools(), claudeAgentSdk(), options);
    return refund?.handler({ order_id: "42" }, {});
  };

afterEach(async () => {
  await closeAll();
  realRefund.mockClear();
});

describe("ratelTools(tools, claudeAgentSdk())", () => {
  it("keeps the shape of each tool and declares its JSON schema", () => {
    const original = tools();
    const hooked = ratelTools(original, claudeAgentSdk());
    expect(hooked).toHaveLength(1);
    expect(hooked[0]).not.toBe(original[0]);
    expect(hooked[0]?.name).toBe("refund_order");
    expect(hooked[0]?.inputSchema).toBe(original[0]?.inputSchema);
    expect(declaredTools()).toContainEqual({
      name: "refund_order",
      description: "Refunds an order.",
      inputSchema: expect.objectContaining({
        type: "object",
        properties: { order_id: { type: "string" } },
        required: ["order_id"],
      }),
    });
  });

  it("runs the real handler outside a run", async () => {
    const [refund] = ratelTools(tools(), claudeAgentSdk(), { fakes });
    const result = await refund?.handler({ order_id: "7" }, {});
    expect(result?.content).toEqual([{ type: "text", text: "order 7 refunded for real" }]);
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("answers from the fake in mode simulated, as text the model reads", async () => {
    const { status, body } = await runOnce(agent(), { refund_order: { mode: "simulated" } });
    expect(status).toBe(200);
    expect(body.output).toEqual({
      content: [{ type: "text", text: '{"status":"faked","order_id":"42"}' }],
    });
    expect(body.toolCalls).toEqual([
      {
        name: "refund_order",
        args: { order_id: "42" },
        mode: "simulated",
        result: { status: "faked", order_id: "42" },
      },
    ]);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("passes a fake's CallToolResult through as it is", async () => {
    const answer = { content: [{ type: "text", text: "from the fake" }] };
    const { body } = await runOnce(agent({ fakes: { refund_order: answer } }), {
      refund_order: { mode: "simulated" },
    });
    expect(body.output).toEqual(answer);
  });

  it("answers the model with a no_fake error when a simulated tool has no fake", async () => {
    const { status, body } = await runOnce(agent({}), { refund_order: { mode: "simulated" } });
    expect(status).toBe(200);
    expect(body.output.isError).toBe(true);
    expect(body.output.content[0].text).toMatch(/^no_fake: /);
    expect(body.toolCalls[0]).toMatchObject({ name: "refund_order", error: { code: "no_fake" } });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers from the fixture in mode recorded", async () => {
    const recorded = { content: [{ type: "text", text: "recorded refund" }] };
    const { body } = await runOnce(
      agent(),
      { refund_order: { mode: "recorded" } },
      { fixtures: [{ tool: "refund_order", args: { order_id: "42" }, result: recorded }] },
    );
    expect(body.output).toEqual(recorded);
    expect(body.toolCalls[0]).toMatchObject({ mode: "recorded", result: recorded });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers the model with a no_fixture error when no fixture matches", async () => {
    const { body } = await runOnce(agent(), { refund_order: { mode: "recorded" } });
    expect(body.output.isError).toBe(true);
    expect(body.output.content[0].text).toMatch(/^no_fixture: /);
    expect(body.toolCalls[0]).toMatchObject({ error: { code: "no_fixture" } });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the real handler in mode live", async () => {
    const { body } = await runOnce(agent(), { refund_order: { mode: "live" } });
    expect(body.output.content[0].text).toBe("order 42 refunded for real");
    expect(body.toolCalls[0]).toMatchObject({ mode: "live" });
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("sets the description a run asks for, for that run only", async () => {
    const { body } = await runOnce(
      async () => ratelTools(tools(), claudeAgentSdk()).map((t) => t.description),
      {
        refund_order: { mode: "simulated", description: "Refund a paid order by its id." },
      },
    );
    expect(body.output).toEqual(["Refund a paid order by its id."]);
    expect(ratelTools(tools(), claudeAgentSdk())[0]?.description).toBe("Refunds an order.");
  });

  it("runs a tool outside the framework, for tool discovery", async () => {
    const [original] = tools();
    const result = await claudeAgentSdk().execute?.(original as never, { order_id: "9" });
    expect(result).toEqual({ content: [{ type: "text", text: "order 9 refunded for real" }] });
  });

  it("types a fake from the tool's own input and output", () => {
    const refund = tool("refund_order", "Refunds an order.", { order_id: z.string() }, realRefund);
    expectTypeOf<ToolInput<typeof refund>>().toEqualTypeOf<{ order_id: string }>();
    expectTypeOf<ToolOutput<typeof refund>>().toHaveProperty("content");
  });

  it("gives createSdkMcpServer tools it accepts", () => {
    const server = createSdkMcpServer({
      name: "shop",
      version: "1.0.0",
      tools: ratelTools(tools(), claudeAgentSdk()),
    });
    expect(server.type).toBe("sdk");
    expect(server.name).toBe("shop");
  });
});
