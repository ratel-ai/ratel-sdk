// Type-level checks of `fake(tool, fn)`: tsc runs this file (tsconfig.type-tests.json); it never
// runs. Each @ts-expect-error is a wrong fake that must not compile.
import { createTool } from "@mastra/core/tools";
import type { FakeOf, ToolInput } from "@ratel-ai/sdk/tools";
import { z } from "zod";
import { fake, type MastraTyping } from "./index.js";

const refundOrder = createTool({
  id: "refund_order",
  description: "Refunds an order.",
  inputSchema: z.object({ order_id: z.string() }),
  outputSchema: z.object({ order_id: z.string(), status: z.literal("refunded") }),
  execute: async ({ order_id }) => ({ order_id, status: "refunded" as const }),
});

// The input and the output come from the tool.
fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, async ({ order_id }) => ({ order_id, status: "refunded" as const }));
fake(refundOrder, { order_id: "A100", status: "refunded" });

// A wrong fake must not compile. `@mastra/core` before 1.2x types `createTool` without its
// schemas (the input and output are `any`): there these checks hold trivially.
type Untyped = 0 extends 1 & ToolInput<MastraTyping, typeof refundOrder> ? true : false;
type Rejects<F> = Untyped extends true
  ? true
  : F extends FakeOf<MastraTyping, typeof refundOrder>
    ? false
    : true;

// The output has no `status`.
const wrongOutput: Rejects<(input: { order_id: string }) => { order_id: string }> = true;
// The input has no `id`.
const wrongInput: Rejects<(input: { id: string }) => { order_id: string; status: "refunded" }> =
  true;
void wrongOutput;
void wrongInput;

// By name, for a tool from an MCP server: untyped.
fake("search_docs", (input) => ({ hits: [], input }));
fake("search_docs", []);
