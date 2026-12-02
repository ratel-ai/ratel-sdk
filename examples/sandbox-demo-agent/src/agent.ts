import { fake, serve } from "@ratel-ai/vercel-ai-sdk";
import { createAgent, tools } from "./support-agent.js";
import "./telemetry.js";

/**
 * The entry point of the image, and the only file with fakes. ratel.yaml sets the mode of each
 * run: `refund_order` is simulated, so a run on Ratel answers from its fake and the real refund
 * never runs. `lookup_order` is live; set it to `simulated` and Ratel's simulator answers it
 * from recorded calls and a model. The input is `{ "message": "..." }`.
 */
serve(createAgent(), {
  fakes: [fake(tools.refund_order, ({ order_id }) => ({ order_id, status: "refunded" }))],
}).then(({ port }) => console.log(`support-demo listens on port ${port}`));
