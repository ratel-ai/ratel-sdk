import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Refund an order. A side effect: a sandbox run simulates it.",
  inputSchema: z.object({ order_id: z.string() }),
  async execute({ order_id }) {
    // A real refund prints a line, so you can see that a simulated run never prints it.
    console.log(`REAL REFUND of ${order_id}`);
    return { order_id, status: "refunded", real: true };
  },
});
