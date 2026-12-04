// Type-level checks of `fake(tool, fn)`: tsc runs this file (tsconfig.type-tests.json); it never
// runs. Each @ts-expect-error is a wrong fake that must not compile.
import { tool } from "@openai/agents";
import { z } from "zod";
import { fake } from "./index.js";

const refundOrder = tool({
  name: "refund_order",
  description: "Refunds an order.",
  parameters: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ({ order_id, status: "refunded" as const }),
});

// The input comes from the tool; the output is not typed (a FunctionTool keeps no type of it).
fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, async ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, { order_id: "A100", status: "refunded" });

// @ts-expect-error: the input has no `id`.
fake(refundOrder, ({ id }) => ({ order_id: id, status: "refunded" as const }));

// By name, for a tool of an MCP server: untyped.
fake("search_issues", []);
