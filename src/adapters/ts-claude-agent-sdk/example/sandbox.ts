// The eval entry of the shop agent: serves POST /ratel/run on $PORT.
//
//   ANTHROPIC_API_KEY=... npx tsx example/sandbox.ts
//
// Each run calls query() with the agent's options. The shop tools answer in the run's modes, from
// these fakes in mode simulated; the built-in tools of Claude Code act only in mode live.
import { fake, serve } from "@ratel-ai/claude-agent-sdk";
import { lookupOrder, options, refundOrder } from "./shop-agent.js";

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

export const fakes = [
  fake(lookupOrder, ({ order_id }) => text({ order_id, status: "delivered", total: "42.00 EUR" })),
  fake(refundOrder, ({ order_id }) => text({ order_id, refunded: true })),
];

if (import.meta.url === `file://${process.argv[1]}`) {
  await serve(options, { agent: "shop-support", fakes });
}
