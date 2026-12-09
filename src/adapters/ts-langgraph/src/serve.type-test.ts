// Type-level checks of `fake(tool, fn)`: tsc runs this file (tsconfig.type-tests.json); it never
// runs. Each @ts-expect-error is a wrong fake that must not compile.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { fake, withRatel } from "./index.js";

const refundOrder = tool(async ({ order_id }) => ({ order_id, status: "refunded" as const }), {
  name: "refund_order",
  description: "Refunds an order.",
  schema: z.object({ order_id: z.string() }),
});

// The input and the output come from the tool.
fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, async ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, { order_id: "A100", status: "refunded" });

// @ts-expect-error: the output has no `status`.
fake(refundOrder, ({ order_id }) => ({ order_id }));

// @ts-expect-error: the input has no `id`.
fake(refundOrder, ({ id }) => ({ order_id: id, status: "refunded" as const }));

// By name, for a tool of an MCP server: untyped.
fake("search_issues", []);

// withRatel keeps the tools' types.
const [wrapped] = withRatel([refundOrder] as const, { agent: "support" });
fake(wrapped, ({ order_id }) => ({ order_id, status: "refunded" as const }));
