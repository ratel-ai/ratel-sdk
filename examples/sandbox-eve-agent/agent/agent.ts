import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

// A scripted model, so the example runs with no provider key: it looks up the order, refunds it,
// then answers with what the tools returned. A real agent names its model here.
export default defineAgent({
  model: mockModel({
    modelId: "support-script",
    provider: "example",
    respond: ({ toolResults }) => {
      if (toolResults.length === 0) {
        return { toolCalls: [{ name: "lookup_order", input: { order_id: "A100" } }] };
      }
      if (toolResults.length === 1) {
        return { toolCalls: [{ name: "refund_order", input: { order_id: "A100" } }] };
      }
      return JSON.stringify(toolResults.map(({ name, output, isError }) => ({ name, output, isError })));
    },
  }),
});
