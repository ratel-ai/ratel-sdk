import { defineTool } from "eve/tools";
import { z } from "zod";

const ORDERS: Record<string, { order_id: string; item: string; total_usd: number }> = {
  A100: { order_id: "A100", item: "Desk lamp", total_usd: 39 },
};

export default defineTool({
  description: "Look up an order by its id.",
  inputSchema: z.object({ order_id: z.string() }),
  async execute({ order_id }) {
    return ORDERS[order_id] ?? { error: `There is no order ${order_id}.` };
  },
});
