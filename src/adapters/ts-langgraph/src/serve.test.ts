import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, ToolMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { DynamicStructuredTool, tool } from "@langchain/core/tools";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import type { RunRequest, ServeHandle } from "@ratel-ai/sdk/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fake, langGraphToolsMapping, serve, withRatel } from "./index.js";

vi.mock("@ratel-ai/sdk", () => {
  throw new Error("serve loaded the native engine");
});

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
  build: (tools: ReturnType<typeof shop>["tools"]) => Parameters<typeof serve>[1] = () => ({}),
) {
  const { tools, refunds } = shop();
  const llm = new ScriptedChatModel({});
  const graph = createReactAgent({ llm, tools: withRatel(tools, { agent: "shop" }) });
  const handle = await serve(graph, { port: 0, host: "127.0.0.1", ...build(tools) });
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
  return { body: await res.json(), refunds, seen: llm.seen };
}

describe("withRatel (LangGraph)", () => {
  it("keeps each tool a LangChain tool, and leaves the tools it got alone", () => {
    const { tools } = shop();
    const [wrapped] = withRatel(tools, { agent: "shop" });
    expect(wrapped).toBeInstanceOf(DynamicStructuredTool);
    expect(wrapped.name).toBe("lookup_order");
    expect(wrapped).not.toBe(tools[0]);
  });

  it("needs the agent's name", () => {
    expect(() => withRatel(shop().tools, { agent: "" })).toThrow(/agent's name/);
  });

  it("runs the tools for real outside a run", async () => {
    const { tools, refunds } = shop();
    const [, refund] = withRatel(tools, { agent: "shop" });
    await refund.invoke({ order_id: "A100" });
    expect(refunds).toEqual(["A100"]);
  });

  it("reads the name, description and JSON schema of a tool", () => {
    const facts = langGraphToolsMapping().read(shop().tools[1], undefined);
    expect(facts).toMatchObject({
      name: "refund_order",
      description: "Refund an order.",
      inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
    });
  });
});

describe("serve (LangGraph)", () => {
  it("answers a simulated tool from its fake in a real ReAct agent, and never runs it", async () => {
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
    expect(body.declaredTools.map((t: { name: string }) => t.name)).toEqual([
      "lookup_order",
      "refund_order",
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

  it("takes only a graph", () => {
    expect(() => serve({} as never)).toThrow(/compiled graph/);
  });
});
