import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, ToolMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { DynamicStructuredTool, tool } from "@langchain/core/tools";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { sandboxTools } from "./serve.js";

const handles: ServeHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

/** A chat model that looks up A100, refunds it, then answers. It keeps the tool messages it saw. */
class ScriptedChatModel extends BaseChatModel {
  seen: string[] = [];
  _llmType() {
    return "scripted";
  }
  bindTools() {
    return this;
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const results = messages.filter((m) => m instanceof ToolMessage);
    this.seen = results.map((m) => String(m.content));
    const call = (name: string, id: string) =>
      new AIMessage({
        content: "",
        tool_calls: [{ name, args: { order_id: "A100" }, id, type: "tool_call" }],
      });
    const message =
      results.length === 0
        ? call("lookup_order", "c1")
        : results.length === 1
          ? call("refund_order", "c2")
          : new AIMessage("Refunded.");
    return { generations: [{ text: String(message.content), message }] };
  }
}

function shop() {
  const refunds: string[] = [];
  const tools = [
    tool(async ({ order_id }) => ({ order_id, item: "Desk lamp" }), {
      name: "lookup_order",
      description: "Look up an order.",
      schema: z.object({ order_id: z.string() }),
    }),
    tool(
      async ({ order_id }) => {
        refunds.push(order_id);
        return { order_id, status: "refunded" };
      },
      {
        name: "refund_order",
        description: "Refund an order.",
        schema: z.object({ order_id: z.string() }),
      },
    ),
  ];
  return { tools, refunds };
}

async function runAgent(
  request: Partial<RunRequest>,
  options: Parameters<typeof sandboxTools>[1] = {},
) {
  const { tools, refunds } = shop();
  const llm = new ScriptedChatModel({});
  const handle = await serve(
    async () => {
      const agent = createReactAgent({ llm, tools: sandboxTools(tools, options) });
      const { messages } = await agent.invoke({
        messages: [{ role: "user", content: "Refund A100" }],
      });
      return { reply: messages.at(-1)?.content };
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
  return { body: await res.json(), refunds, seen: llm.seen };
}

describe("sandboxTools (LangGraph)", () => {
  it("keeps each tool a LangChain tool", () => {
    const [wrapped] = sandboxTools(shop().tools);
    expect(wrapped).toBeInstanceOf(DynamicStructuredTool);
    expect(wrapped.name).toBe("lookup_order");
  });

  it("answers a simulated tool from its fake in a real ReAct agent, and never runs it", async () => {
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

  it("gives the model no_fake for a simulated tool with no fake", async () => {
    const { body, refunds, seen } = await runAgent({
      tools: { lookup_order: { mode: "live" }, refund_order: { mode: "simulated" } },
    });
    expect(refunds).toEqual([]);
    expect(body.toolCalls[1]).toMatchObject({ mode: "simulated", error: { code: "no_fake" } });
    expect(seen.join("\n")).toContain("has no fake");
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
});
