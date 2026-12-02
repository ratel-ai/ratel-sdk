import { createAgent } from "./support-agent.js";
import { flush } from "./telemetry.js";

/** A run on this machine, with the real tools. */
const message = process.argv[2] ?? "My desk lamp of order A100 never worked. Can I have a refund?";

try {
  const result = await createAgent().generate({ prompt: message, options: {} });
  console.log(result.text);
} finally {
  // A lost trace must not lose the answer.
  await flush().catch(() => {});
}
