import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";
import { declaredTools, ratelTools } from "@ratel-ai/sdk/tools";
import { tool as aiTool, generateText, jsonSchema, type LanguageModel, type Tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { aiSdk } from "./aisdk.js";
import { MockLanguageModelV2, usage } from "./test-support/mock-model.js";
import { tool } from "./tools-hook.js";

const realRefund = vi.fn(async ({ orderId }: { orderId: string }) => ({
  orderId,
  status: "refunded for real",
}));

/** The agent's own tools, built with the adapter's `tool()` and a fake. */
function agentTools() {
  return {
    refundOrder: tool({
      description: "Refunds an order.",
      inputSchema: z.object({ orderId: z.string() }),
      execute: realRefund,
      fake: ({ orderId }) => ({ orderId, status: "faked" }),
    }),
  };
}

/** The tools of an MCP server, as `mcp.tools()` returns them: built without Ratel. */
function mcpTools(execute: () => Promise<unknown>): Record<string, Tool> {
  return {
    create_issue: aiTool({
      description: "Creates an issue.",
      inputSchema: jsonSchema<{ title: string }>({
        type: "object",
        properties: { title: { type: "string" } },
      }),
      execute,
    }) as Tool,
  };
}

const call = (t: Tool | undefined, input: unknown) =>
  (t?.execute as (input: unknown, options: unknown) => Promise<unknown>)(input, {
    toolCallId: "c1",
    messages: [],
  });

const handles: ServeHandle[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  realRefund.mockClear();
});

async function run(
  agent: () => Promise<unknown>,
  tools: RunRequest["tools"],
  extra: Partial<RunRequest> = {},
) {
  const handle = await serve(agent, { port: 0, host: "127.0.0.1" });
  handles.push(handle);
  const body: RunRequest = {
    v: 1,
    runId: "run_1",
    input: {},
    params: {},
    tools,
    fixtures: [],
    ...extra,
  };
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

const refund = () => call(ratelTools(agentTools(), aiSdk()).refundOrder, { orderId: "42" });

describe("tool() and ratelTools(tools, aiSdk())", () => {
  it("runs the real tool outside a run", async () => {
    expect(await refund()).toEqual({ orderId: "42", status: "refunded for real" });
    expect(await call(agentTools().refundOrder, { orderId: "7" })).toEqual({
      orderId: "7",
      status: "refunded for real",
    });
  });

  it("answers from the fake in mode simulated, and never runs the tool", async () => {
    const body = await run(refund, { refundOrder: { mode: "simulated" } });
    expect(body.output).toEqual({ orderId: "42", status: "faked" });
    expect(body.toolCalls).toEqual([
      {
        name: "refundOrder",
        args: { orderId: "42" },
        mode: "simulated",
        result: { orderId: "42", status: "faked" },
      },
    ]);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers from the fixture in mode recorded", async () => {
    const body = await run(
      refund,
      { refundOrder: { mode: "recorded" } },
      { fixtures: [{ tool: "refundOrder", args: { orderId: "42" }, result: { s: "rec" } }] },
    );
    expect(body.output).toEqual({ s: "rec" });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the real tool in mode live", async () => {
    const body = await run(refund, { refundOrder: { mode: "live" } });
    expect(body.output).toEqual({ orderId: "42", status: "refunded for real" });
    expect(body.toolCalls[0].mode).toBe("live");
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("declares the tool by its key, with its JSON schema", async () => {
    const body = await run(async () => ratelTools(agentTools(), aiSdk()) && "ok", {});
    expect(body.declaredTools).toContainEqual({
      name: "refundOrder",
      description: "Refunds an order.",
      inputSchema: expect.objectContaining({
        type: "object",
        properties: { orderId: { type: "string" } },
      }),
    });
  });

  it("refuses a tool of tool() that no record named, inside a run", async () => {
    const body = await run(
      () =>
        call(agentTools().refundOrder, { orderId: "42" }).catch(
          (error: { code?: string }) => error.code,
        ),
      {},
    );
    expect(body.output).toBe("not_named");
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("sets the description a run sets", async () => {
    const body = await run(async () => ratelTools(agentTools(), aiSdk()).refundOrder.description, {
      refundOrder: { mode: "simulated", description: "Refunds a paid order." },
    });
    expect(body.output).toBe("Refunds a paid order.");
  });

  it("hooks an MCP server's tools with the fakes of the options", async () => {
    const realCreate = vi.fn(async () => ({ id: "real" }));
    const body = await run(
      () =>
        call(
          ratelTools(mcpTools(realCreate), aiSdk(), { fakes: { create_issue: { id: "fake" } } })
            .create_issue,
          { title: "Bug" },
        ),
      { create_issue: { mode: "simulated" } },
    );
    expect(body.output).toEqual({ id: "fake" });
    expect(body.toolCalls[0]).toMatchObject({ name: "create_issue", mode: "simulated" });
    expect(realCreate).not.toHaveBeenCalled();
    expect(declaredTools().map((d) => d.name)).toContain("create_issue");
  });

  it("answers the model's tool call from the fake inside generateText", async () => {
    const model = new MockLanguageModelV2([
      {
        content: [
          {
            type: "tool-call",
            toolCallId: "refund-0",
            toolName: "refundOrder",
            input: JSON.stringify({ orderId: "42" }),
          },
        ],
        finishReason: "tool-calls",
        usage,
        warnings: [],
      },
    ]);
    const body = await run(
      async () => {
        const result = await generateText({
          model: model as unknown as LanguageModel,
          tools: ratelTools(agentTools(), aiSdk()),
          prompt: "Refund order 42",
        });
        return result.toolResults.map((r) => (r as { output?: unknown }).output);
      },
      { refundOrder: { mode: "simulated" } },
    );
    expect(body.output).toEqual([{ orderId: "42", status: "faked" }]);
    expect(realRefund).not.toHaveBeenCalled();
  });
});
