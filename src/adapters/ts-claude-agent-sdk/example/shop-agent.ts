// A support agent on the Claude Agent SDK, runnable as a Ratel sandbox.
//
//   ANTHROPIC_API_KEY=... npx tsx example/shop-agent.ts     # serves POST /ratel/run on $PORT
//
// Its two shop tools come from tool() of @ratel-ai/claude-agent-sdk, each with its fake; the
// built-in tools of Claude Code go through ratelHooks().
import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import { ratelHooks, tool } from "@ratel-ai/claude-agent-sdk";
import { recordUsage, serve } from "@ratel-ai/sdk/serve";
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
  { fake: ({ order_id }) => text({ order_id, status: "delivered", total: "42.00 EUR" }) },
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
  { fake: ({ order_id }) => text({ order_id, refunded: true }) },
);

/** Answer one customer message. The server is built here, inside the run. */
export async function answer(question: string): Promise<string> {
  const shop = createSdkMcpServer({
    name: "shop",
    version: "1.0.0",
    tools: [lookupOrder, refundOrder],
  });
  let reply = "";
  for await (const message of query({
    prompt: question,
    options: {
      systemPrompt: "You are the support agent of a web shop. Use the shop tools to act.",
      mcpServers: { shop },
      allowedTools: ["mcp__shop__lookup_order", "mcp__shop__refund_order"],
      hooks: ratelHooks(),
      maxTurns: 8,
    },
  })) {
    if (message.type === "result") {
      recordUsage({
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        costUsd: message.total_cost_usd,
      });
      if (message.subtype === "success") reply = message.result;
    }
  }
  return reply;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await serve(async ({ input }) => ({
    reply: await answer(String((input as { message?: unknown })?.message ?? "")),
  }));
}
