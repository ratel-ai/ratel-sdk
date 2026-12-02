// A support agent on the Claude Agent SDK: its tools and its options, as in production.
//
// Two shop tools on an in-process MCP server. `withRatel` puts them in the agent's Ratel catalog
// and adds the hooks for the built-in tools; outside a sandbox run, everything runs as before.
import { createSdkMcpServer, type Options, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { withRatel } from "@ratel-ai/claude-agent-sdk";
import { z } from "zod";

const SHOP = "https://shop.example.com/api/orders";
const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

export const lookupOrder = tool(
  "lookup_order",
  "Look up an order by its id: its status and its total.",
  { order_id: z.string() },
  async ({ order_id }) => text(await (await fetch(`${SHOP}/${order_id}`)).json()),
);

export const refundOrder = tool(
  "refund_order",
  "Refund a paid order in full.",
  { order_id: z.string(), reason: z.string() },
  async ({ order_id, reason }) => {
    const res = await fetch(`${SHOP}/${order_id}/refund`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
    return text(await res.json());
  },
);

/** The agent: the options of each `query()`. */
export const options: Options = {
  systemPrompt: "You are the support agent of a web shop. Use the shop tools to act.",
  mcpServers: {
    shop: createSdkMcpServer({ name: "shop", version: "1.0.0", tools: [lookupOrder, refundOrder] }),
  },
  allowedTools: ["mcp__shop__lookup_order", "mcp__shop__refund_order"],
  maxTurns: 8,
};

// In production: the tools go in the agent's Ratel catalog at their first call.
const production = withRatel(options, { agent: "shop-support" });

/** Answer one customer message in production. */
export async function answer(question: string): Promise<string> {
  let reply = "";
  for await (const message of query({ prompt: question, options: production })) {
    if (message.type === "result" && message.subtype === "success") reply = message.result;
  }
  return reply;
}
