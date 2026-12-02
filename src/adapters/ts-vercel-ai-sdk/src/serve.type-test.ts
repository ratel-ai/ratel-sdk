// Type-level checks of `fake(tool, fn)`: tsc runs this file (tsconfig.type-tests.json); it never
// runs. Each @ts-expect-error is a wrong fake that must not compile.
import { tool } from "ai";
import { z } from "zod";
import { fake, withRatel } from "./index.js";

const refundOrder = tool({
  description: "Refunds an order.",
  inputSchema: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ({ order_id, status: "refunded" as const }),
});

// The input and the output come from the tool.
fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, async ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, { order_id: "A100", status: "refunded" });

// @ts-expect-error: the output has no `status`.
fake(refundOrder, ({ order_id }) => ({ order_id }));

// @ts-expect-error: the input has no `id`.
fake(refundOrder, ({ id }) => ({ order_id: id, status: "refunded" as const }));

// @ts-expect-error: a fixed value of the wrong shape.
fake(refundOrder, { order: "A100" });

// By name, for a tool from an MCP server: untyped.
fake("search_docs", (input) => ({ hits: [], input }));
fake("search_docs", []);

// withRatel keeps the tools' types.
const tools = withRatel({ refund_order: refundOrder }, { agent: "support" });
fake(tools.refund_order, ({ order_id }) => ({ order_id, status: "refunded" as const }));
