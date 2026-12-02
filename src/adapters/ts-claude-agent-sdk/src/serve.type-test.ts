// Type-level checks of `fake(tool, fn)`: tsc runs this file (tsconfig.example.json); it never
// runs. Each @ts-expect-error is a wrong fake that must not compile.
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { fake, serve, withRatel } from "./index.js";

const refundOrder = tool(
  "refund_order",
  "Refunds an order.",
  { order_id: z.string(), amount: z.number() },
  async ({ order_id }) => ({ content: [{ type: "text", text: order_id }] }),
);

const answer = (text: string) => ({ content: [{ type: "text" as const, text }] });

// The input comes from the tool's zod shape; the output is a CallToolResult.
fake(refundOrder, ({ order_id, amount }) => answer(`${order_id} ${amount.toFixed(2)}`));
fake(refundOrder, async ({ order_id }) => answer(order_id));
fake(refundOrder, (_input, { name }) => answer(name));
fake(refundOrder, answer("refunded"));

// @ts-expect-error: the input has no `id`.
fake(refundOrder, ({ id }) => answer(id));

// @ts-expect-error: `amount` is a number.
fake(refundOrder, ({ amount }) => answer(amount));

// @ts-expect-error: the output is not a CallToolResult.
fake(refundOrder, ({ order_id }) => ({ order_id, refunded: true }));

// @ts-expect-error: a fixed value of the wrong shape.
fake(refundOrder, "refunded");

// By name, for any tool: untyped.
fake("refund_order", (input) => ({ refunded: true, input }));

// serve and withRatel take the options of query().
void serve({ maxTurns: 4 }, { agent: "support", fakes: [fake(refundOrder, answer("ok"))] });
const options: { maxTurns?: number } = withRatel({ maxTurns: 4 }, { agent: "support" });
void options;
