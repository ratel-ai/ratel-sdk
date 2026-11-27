import { Agent, type Model, type ModelResponse, run, tool, Usage } from "@openai/agents";
import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { sandboxTools } from "./serve.js";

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

async function runAgent(
  request: Partial<RunRequest>,
  options: Parameters<typeof sandboxTools>[1] = {},
) {
  const { tools, refunds } = shop();
  const model = new ScriptedModel();
  const handle = await serve(
    async () => {
      const agent = new Agent({
        name: "shop",
        instructions: "Help.",
        model,
        tools: sandboxTools(tools, options),
      });
      const result = await run(agent, "Refund A100");
      return { reply: result.finalOutput };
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
      ...request,
    }),
  });
  return { body: await res.json(), refunds, seen: model.seen };
}

describe("sandboxTools (OpenAI Agents)", () => {
  it("answers a simulated tool from its fake in a real run, and never runs it", async () => {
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

  it("runs a live tool for real", async () => {
    const { refunds } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "live" } },
    });
    expect(refunds).toEqual(["A100"]);
  });

  it("leaves hosted tools as they are", () => {
    const hosted = { type: "hosted_tool", name: "web_search" };
    expect(sandboxTools([hosted])[0]).toBe(hosted);
  });
});
